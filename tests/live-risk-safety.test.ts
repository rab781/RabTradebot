/**
 * Live-trading safety fixes from the execution-path review:
 *  #1 exit quantity respects the base asset actually free (BUY fee taken in base)
 *  #3 daily-loss limit, circuit breaker that halts entries, kill switch, persisted state
 *  #5 the startup recovery gate does not block exits
 *  #6 no second SELL: overlapping ticks, concurrent exits, already-closed trades
 */
jest.mock('../src/services/databaseService', () => ({
    db: {
        countOpenLiveTrades: jest.fn(),
        saveTrade: jest.fn(),
        getTradeById: jest.fn(),
        closeTrade: jest.fn(),
        getOpenLiveTrades: jest.fn(),
        updateTradeRisk: jest.fn(),
        updateLiveTradeExecution: jest.fn(),
        getPendingLiveTrades: jest.fn(),
        getUserPreference: jest.fn(),
        setUserPreference: jest.fn(),
        logError: jest.fn(),
    },
}));

jest.mock('../src/services/binanceOrderService', () => ({
    binanceOrderService: {
        isConfigured: jest.fn(),
        getSymbolInfo: jest.fn(),
        getAccountBalance: jest.fn(),
        getCurrentPrice: jest.fn(),
        getAllPrices: jest.fn(),
        roundToStepSize: jest.fn(),
        cancelOrder: jest.fn(),
        getOrderStatus: jest.fn(),
        placeStopLossLimitOrder: jest.fn(),
    },
}));

import { ExecutionFill } from '../src/domain/execution';
import {
    InMemoryRiskStateStore,
    LiveRiskGuard,
    LiveTradingHaltedError,
    readLiveRiskLimits,
    RISK_KEYS,
} from '../src/services/liveRiskGuard';
import { RealTradingEngine } from '../src/services/realTradingEngine';
import { RiskMonitorLoop } from '../src/services/riskMonitorLoop';
import { db } from '../src/services/databaseService';
import { binanceOrderService } from '../src/services/binanceOrderService';
import { SignalResult } from '../src/services/signalGenerator';
import { IStrategy } from '../src/types/strategy';

const NOW = Date.UTC(2026, 11, 18, 10, 0, 0);
const LIMITS = { maxDailyLossPct: 0.05, maxDrawdownPct: 0.15 };

function makeGuard(store = new InMemoryRiskStateStore(), now = () => NOW): LiveRiskGuard {
    return new LiveRiskGuard(store, LIMITS, now);
}

const strategy: IStrategy = {
    name: 'OpenClawStrategy',
    version: '1.0.0',
    timeframe: '5m',
    canShort: true,
    stoploss: -0.03,
    minimalRoi: { '0': 0.1 },
    trailingStop: true,
    trailingStopPositive: 0.01,
    trailingStopPositiveOffset: 0.02,
    stakeAmount: 'unlimited',
    maxOpenTrades: 3,
    startupCandleCount: 10,
    processOnlyNewCandles: true,
    useExitSignal: true,
    exitProfitOnly: false,
    exitProfitOffset: 0,
    ignoreRoiIfEntrySignal: false,
    populateIndicators: (df) => df,
    populateEntryTrend: (df) => df,
    populateExitTrend: (df) => df,
};

const riskParams = {
    riskPerTrade: 0.01,
    maxPositionSize: 0.15,
    minPositionSize: 0.01,
    maxOpenTrades: 3,
    stopLossPctFallback: 0.03,
    expectedWinRate: 0.55,
    rewardRiskRatio: 2,
};

const buySignal: SignalResult = {
    action: 'BUY',
    price: 0,
    stopLoss: 0,
    takeProfit: 0,
    confidence: 0.8,
    reason: 'test',
    text: 'test',
};

function sellFill(quantity: number, overrides: Partial<ExecutionFill> = {}): ExecutionFill {
    return {
        product: 'SPOT',
        symbol: 'BTCUSDT',
        side: 'SELL',
        reduceOnly: true,
        orderId: 900,
        status: 'FILLED',
        requestedQuantity: quantity,
        executedQuantity: quantity,
        cumulativeQuoteQuantity: quantity * 50000,
        averageFillPrice: 50000,
        requiresReconciliation: false,
        ...overrides,
    };
}

function openTrade(overrides: Record<string, unknown> = {}) {
    return {
        id: 'trade-1',
        userId: 1,
        symbol: 'BTCUSDT',
        side: 'BUY',
        entryPrice: 50000,
        quantity: 0.01,
        status: 'LIVE_OPEN',
        tags: JSON.stringify({ product: 'SPOT', protectiveOrderIds: [] }),
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    (binanceOrderService.isConfigured as jest.Mock).mockReturnValue(true);
    (binanceOrderService.getSymbolInfo as jest.Mock).mockResolvedValue({
        minQty: 0.00001,
        maxQty: 1000,
        stepSize: 0.00001,
        minNotional: 5,
        tickSize: 0.01,
    });
    (binanceOrderService.getCurrentPrice as jest.Mock).mockResolvedValue(50000);
    // Identity rounding keeps the assertions about which quantity was chosen exact.
    (binanceOrderService.roundToStepSize as jest.Mock).mockImplementation((q: number) => q);
    (db.countOpenLiveTrades as jest.Mock).mockResolvedValue(0);
    (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([]);
    (db.closeTrade as jest.Mock).mockResolvedValue({});
    (db.saveTrade as jest.Mock).mockResolvedValue({ id: 'new-trade' });
});

describe('#3 LiveRiskGuard', () => {
    it('halts new entries after the daily loss limit, until the next UTC midnight', async () => {
        let now = NOW;
        const guard = makeGuard(new InMemoryRiskStateStore(), () => now);

        await expect(guard.assertEntryAllowed(1, 1000)).resolves.toEqual(expect.objectContaining({ halt: null }));

        const evaluation = await guard.evaluate(1, 940); // -6% in the same UTC day
        expect(evaluation.dailyLossBreached).toBe(true);
        expect(evaluation.newlyHalted).toBe(true);
        expect(evaluation.halt).toEqual(expect.objectContaining({
            reason: 'daily_loss',
            until: '2026-12-19T00:00:00.000Z',
        }));
        await expect(guard.assertEntryAllowed(1, 940)).rejects.toBeInstanceOf(LiveTradingHaltedError);

        // Next UTC day: the halt has expired and the day baseline restarts.
        now = Date.UTC(2026, 11, 19, 0, 0, 1);
        await expect(guard.assertEntryAllowed(1, 940)).resolves.toEqual(expect.objectContaining({
            halt: null,
            dayStartEquity: 940,
        }));
    });

    it('trips the circuit breaker on drawdown from peak and keeps it until an operator resumes', async () => {
        let now = NOW;
        const guard = makeGuard(new InMemoryRiskStateStore(), () => now);

        await guard.evaluate(1, 1000);
        const evaluation = await guard.evaluate(1, 840); // -16% from peak
        expect(evaluation.drawdownBreached).toBe(true);
        expect(evaluation.halt).toEqual(expect.objectContaining({ reason: 'circuit_breaker', until: null }));

        // A breaker does not expire with the day.
        now = Date.UTC(2026, 11, 25);
        await expect(guard.assertEntryAllowed(1, 840)).rejects.toThrow(/circuit_breaker/);
    });

    it('keeps peak, day start and halt across a restart (same store, new guard)', async () => {
        const store = new InMemoryRiskStateStore();
        await makeGuard(store).evaluate(1, 1000);
        await makeGuard(store).evaluate(1, 840);

        const afterRestart = makeGuard(store);
        expect(await afterRestart.getActiveHalt(1)).toEqual(expect.objectContaining({ reason: 'circuit_breaker' }));
        const evaluation = await afterRestart.evaluate(1, 840);
        expect(evaluation.peakEquity).toBe(1000);
        expect(evaluation.newlyHalted).toBe(false);
    });

    it('replaces a daily halt with the breaker, but never overrides a kill switch', async () => {
        const store = new InMemoryRiskStateStore();
        const guard = makeGuard(store);
        await guard.evaluate(1, 1000);
        expect((await guard.evaluate(1, 940)).halt?.reason).toBe('daily_loss');
        expect((await guard.evaluate(1, 800)).halt?.reason).toBe('circuit_breaker');

        const other = makeGuard();
        await other.halt(2, 'kill_switch', null, 'manual');
        await other.evaluate(2, 1000);
        const evaluation = await other.evaluate(2, 500);
        expect(evaluation.drawdownBreached).toBe(true);
        expect(evaluation.halt?.reason).toBe('kill_switch');
        expect(evaluation.newlyHalted).toBe(false);
    });

    it('resume clears the halt and re-baselines on the next equity', async () => {
        const guard = makeGuard();
        await guard.evaluate(1, 1000);
        await guard.evaluate(1, 800);
        await guard.resume(1);

        expect(await guard.getActiveHalt(1)).toBeNull();
        const evaluation = await guard.assertEntryAllowed(1, 800);
        expect(evaluation.peakEquity).toBe(800);
        expect(evaluation.dayStartEquity).toBe(800);
    });

    it('reads limits from env and ignores values outside (0, 1)', () => {
        expect(readLiveRiskLimits({})).toEqual({ maxDailyLossPct: 0.05, maxDrawdownPct: 0.15 });
        expect(readLiveRiskLimits({ LIVE_MAX_DAILY_LOSS_PCT: '0.03', LIVE_MAX_DRAWDOWN_PCT: '0.1' }))
            .toEqual({ maxDailyLossPct: 0.03, maxDrawdownPct: 0.1 });
        expect(readLiveRiskLimits({ LIVE_MAX_DAILY_LOSS_PCT: '5', LIVE_MAX_DRAWDOWN_PCT: 'abc' }))
            .toEqual({ maxDailyLossPct: 0.05, maxDrawdownPct: 0.15 });
    });
});

describe('#1 exit quantity follows the base asset actually free', () => {
    it('sells the free amount when the BUY fee was taken in the base asset', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ quantity: 0.01 }));
        // 0.1% fee taken in BTC: the account holds 0.00999, not 0.01.
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'BTC', free: '0.00999', locked: '0' },
        ]);
        const executeMarket = jest.fn().mockResolvedValue(sellFill(0.00999));
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);

        await engine.executeExit('trade-1', 'stop_loss_triggered');

        expect(executeMarket).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.00999 }));
        expect(db.logError).toHaveBeenCalledWith(expect.objectContaining({
            level: 'WARN',
            message: expect.stringContaining('Exit quantity capped to free BTC'),
        }));
    });

    it('never sells more than the trade owns when the account holds extra coins', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ quantity: 0.01 }));
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'BTC', free: '2.5', locked: '0' },
        ]);
        const executeMarket = jest.fn().mockResolvedValue(sellFill(0.01));
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);

        await engine.executeExit('trade-1', 'take_profit_triggered');

        expect(executeMarket).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.01 }));
    });

    it('sends no order when no base asset is free', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade());
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '1000', locked: '0' },
        ]);
        const executeMarket = jest.fn();
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);

        await expect(engine.executeExit('trade-1', 'stop_loss_triggered')).rejects.toThrow(/No free BTC/);
        expect(executeMarket).not.toHaveBeenCalled();
    });
});

describe('#5 and #6 exits', () => {
    beforeEach(() => {
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'BTC', free: '0.01', locked: '0' },
        ]);
    });

    it('allows an exit while the startup recovery gate is still closed', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade());
        const executeMarket = jest.fn().mockResolvedValue(sellFill(0.01));
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);
        engine.requireStartupRecovery();

        await expect(engine.executeExit('trade-1', 'stop_loss_triggered')).resolves.toBeDefined();
        expect(executeMarket).toHaveBeenCalledTimes(1);

        // Entries stay blocked by the same gate.
        await expect(engine.executeEntry({ userId: 1, symbol: 'BTCUSDT', signal: buySignal, strategy, riskParams }))
            .rejects.toThrow(/startup order reconciliation/);
    });

    it.each(['CLOSED', 'CANCELLED'])('refuses to sell a trade that is already %s', async (status) => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ status }));
        const executeMarket = jest.fn();
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);

        await expect(engine.executeExit('trade-1', 'stop_loss_triggered')).rejects.toThrow(/already/);
        expect(executeMarket).not.toHaveBeenCalled();
    });

    it('rejects a second concurrent exit for the same trade', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade());
        let releaseFirst!: (fill: ExecutionFill) => void;
        const executeMarket = jest.fn(() => new Promise<ExecutionFill>((resolve) => { releaseFirst = resolve; }));
        const engine = new RealTradingEngine(undefined, { executeMarket } as any);

        const first = engine.executeExit('trade-1', 'stop_loss_triggered');
        await expect(engine.executeExit('trade-1', 'circuit_breaker')).rejects.toThrow(/already in progress/);

        // Let the first exit reach the exchange call, then finish it.
        for (let i = 0; i < 20 && executeMarket.mock.calls.length === 0; i += 1) {
            await Promise.resolve();
        }
        releaseFirst(sellFill(0.01));
        await first;
        expect(executeMarket).toHaveBeenCalledTimes(1);

        // Once finished, the lock is released (the trade is CLOSED now, so it is refused by status).
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ status: 'CLOSED' }));
        await expect(engine.executeExit('trade-1', 'manual')).rejects.toThrow(/already CLOSED/);
    });
});

describe('#3 entries respect the risk guard', () => {
    beforeEach(() => {
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '940', locked: '0' },
        ]);
    });

    it('blocks a new entry after the daily loss limit, before any order', async () => {
        const store = new InMemoryRiskStateStore();
        await store.set(1, RISK_KEYS.dayStart, JSON.stringify({ date: '2026-12-18', equity: 1000 }));
        const executeMarket = jest.fn();
        const engine = new RealTradingEngine(undefined, { executeMarket } as any, undefined, makeGuard(store));

        await expect(engine.executeEntry({ userId: 1, symbol: 'BTCUSDT', signal: buySignal, strategy, riskParams }))
            .rejects.toThrow(/daily_loss/);
        expect(executeMarket).not.toHaveBeenCalled();
    });

    it('blocks a new entry while the kill switch is on', async () => {
        const guard = makeGuard();
        await guard.halt(1, 'kill_switch', null, 'manual');
        const executeMarket = jest.fn();
        const engine = new RealTradingEngine(undefined, { executeMarket } as any, undefined, guard);

        await expect(engine.executeEntry({ userId: 1, symbol: 'BTCUSDT', signal: buySignal, strategy, riskParams }))
            .rejects.toBeInstanceOf(LiveTradingHaltedError);
        expect(executeMarket).not.toHaveBeenCalled();
    });

    it('fails closed when an open position cannot be valued', async () => {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([openTrade({ symbol: 'ETHUSDT', quantity: 1 })]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 50000 });
        const executeMarket = jest.fn();
        const engine = new RealTradingEngine(undefined, { executeMarket } as any, undefined, makeGuard());

        await expect(engine.executeEntry({ userId: 1, symbol: 'BTCUSDT', signal: buySignal, strategy, riskParams }))
            .rejects.toThrow(/Cannot value open position ETHUSDT/);
        expect(executeMarket).not.toHaveBeenCalled();
    });
});

describe('#3 and #6 RiskMonitorLoop', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('does not start a second tick while one is still running (no second SELL)', async () => {
        jest.useFakeTimers();
        const trade = openTrade({ stopLoss: 49000, takeProfit: 0 });
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([trade]);
        (binanceOrderService.getAllPrices as jest.Mock)
            .mockResolvedValueOnce({ BTCUSDT: 50000 })
            .mockResolvedValue({ BTCUSDT: 40000 });
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '500', locked: '0' },
        ]);
        // The exchange hangs: the exit never returns.
        const executeExit = jest.fn(() => new Promise(() => {}));
        const loop = new RiskMonitorLoop({ executeExit } as any, {
            pollIntervalMs: 1000,
            trailingStopPositive: 0.01,
            circuitBreakerDrawdownPct: 0.9,
        });

        await loop.start();
        await jest.advanceTimersByTimeAsync(1000); // tick 2: stop loss, exit hangs
        await jest.advanceTimersByTimeAsync(3000); // ticks 3-5 must be skipped
        loop.stop();

        expect(executeExit).toHaveBeenCalledTimes(1);
    });

    it('keeps checking other trades when one exit fails', async () => {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([
            openTrade({ id: 't-a', symbol: 'ETHUSDT', entryPrice: 3000, stopLoss: 2900 }),
            openTrade({ id: 't-b', symbol: 'BTCUSDT', entryPrice: 50000, stopLoss: 49000 }),
        ]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ ETHUSDT: 2800, BTCUSDT: 48000 });
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '500', locked: '0' },
        ]);
        const executeExit = jest.fn((id: string) =>
            id === 't-a' ? Promise.reject(new Error('Binance down')) : Promise.resolve({}),
        );
        const loop = new RiskMonitorLoop({ executeExit } as any, {
            pollIntervalMs: 1000,
            trailingStopPositive: 0.01,
            circuitBreakerDrawdownPct: 0.9,
        });

        await loop.start();
        loop.stop();

        expect(executeExit).toHaveBeenCalledWith('t-a', 'stop_loss_triggered');
        expect(executeExit).toHaveBeenCalledWith('t-b', 'stop_loss_triggered');
    });

    it('does not count capital moved into a position as a loss', async () => {
        const store = new InMemoryRiskStateStore();
        await store.set(1, RISK_KEYS.peak, '1000'); // equity before the BUY
        const guard = makeGuard(store);
        // 150 USDT went into 0.003 BTC; price unchanged.
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([
            openTrade({ quantity: 0.003, stopLoss: 40000, takeProfit: 60000 }),
        ]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 50000 });
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '850', locked: '0' },
        ]);
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, undefined, undefined, undefined, guard);

        await loop.start();
        loop.stop();

        expect(executeExit).not.toHaveBeenCalled();
        expect(await guard.getActiveHalt(1)).toBeNull();
    });

    it('trips the breaker on drawdown from peak, closes positions and halts entries', async () => {
        const store = new InMemoryRiskStateStore();
        await store.set(1, RISK_KEYS.peak, '1000');
        const guard = makeGuard(store);
        const notifier = jest.fn().mockResolvedValue(undefined);
        // Earlier realized losses left 300 USDT; the open position is flat at
        // 500, so equity is 800 (-20% from peak). Price stays above the trailing
        // stop (entry x 0.99), so only the breaker closes it.
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([
            openTrade({ quantity: 0.01, stopLoss: 10000, takeProfit: 0 }),
        ]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 50000 });
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '300', locked: '0' },
        ]);
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, undefined, notifier, undefined, guard);

        await loop.start();
        loop.stop();

        expect(executeExit).toHaveBeenCalledWith('trade-1', 'circuit_breaker');
        expect(notifier).toHaveBeenCalledWith(expect.stringContaining('CIRCUIT BREAKER aktif'), 1);
        expect(await guard.getActiveHalt(1)).toEqual(expect.objectContaining({ reason: 'circuit_breaker', until: null }));
    });

    it('announces the daily loss halt once and leaves positions open', async () => {
        const store = new InMemoryRiskStateStore();
        await store.set(1, RISK_KEYS.dayStart, JSON.stringify({ date: '2026-12-18', equity: 1000 }));
        await store.set(1, RISK_KEYS.peak, '1000');
        const guard = makeGuard(store);
        const notifier = jest.fn().mockResolvedValue(undefined);
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([
            openTrade({ quantity: 0.01, stopLoss: 10000, takeProfit: 0 }),
        ]);
        // Equity 440 + 0.01 * 50000 = 940: -6% today, -6% from peak.
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 50000 });
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '440', locked: '0' },
        ]);
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, undefined, notifier, undefined, guard);

        await loop.start();
        loop.stop();

        expect(executeExit).not.toHaveBeenCalled();
        expect(notifier).toHaveBeenCalledTimes(1);
        expect(notifier).toHaveBeenCalledWith(expect.stringContaining('Batas rugi harian'), 1);
        expect(await guard.getActiveHalt(1)).toEqual(expect.objectContaining({ reason: 'daily_loss' }));
    });
});

describe('trailing stop arms only after the activation offset', () => {
    const config = { pollIntervalMs: 1000, trailingStopPositive: 0.01, circuitBreakerDrawdownPct: 0.9 };

    beforeEach(() => {
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '100000', locked: '0' },
        ]);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    async function runOnce(trade: Record<string, unknown>, price: number) {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([trade]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: price });
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, config);
        await loop.start();
        loop.stop();
        return executeExit;
    }

    it.each([49800, 50000, 50900])('keeps the entry stop loss for a long at %d (below +2%%)', async (price) => {
        const executeExit = await runOnce(openTrade({ stopLoss: 48500, takeProfit: 0 }), price);
        expect(db.updateTradeRisk).not.toHaveBeenCalled();
        expect(executeExit).not.toHaveBeenCalled();
    });

    it('trails a long 1% under the high once it reaches +2%', async () => {
        await runOnce(openTrade({ stopLoss: 48500, takeProfit: 0 }), 51000);
        expect(db.updateTradeRisk).toHaveBeenCalledWith('trade-1', expect.objectContaining({ stopLoss: 50490 }));
    });

    it('stays armed after the price falls back, and exits on the trailed stop', async () => {
        jest.useFakeTimers();
        const trade = openTrade({ stopLoss: 48500, takeProfit: 0 });
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([trade]);
        (binanceOrderService.getAllPrices as jest.Mock)
            .mockResolvedValueOnce({ BTCUSDT: 51000 }) // arms, stop -> 50490
            .mockResolvedValueOnce({ BTCUSDT: 50600 }) // under +2% again, stop stays
            .mockResolvedValue({ BTCUSDT: 50400 }); // hits the trailed stop
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, config);

        await loop.start();
        await jest.advanceTimersByTimeAsync(1000);
        expect(executeExit).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1000);
        loop.stop();

        expect(db.updateTradeRisk).toHaveBeenCalledTimes(1);
        expect(executeExit).toHaveBeenCalledWith('trade-1', 'stop_loss_triggered');
    });

    it('applies the same offset to a short', async () => {
        await runOnce(openTrade({ side: 'SELL', stopLoss: 51500, takeProfit: 0 }), 49500);
        expect(db.updateTradeRisk).not.toHaveBeenCalled();

        await runOnce(openTrade({ side: 'SELL', stopLoss: 51500, takeProfit: 0 }), 49000);
        expect(db.updateTradeRisk).toHaveBeenCalledWith('trade-1', expect.objectContaining({ stopLoss: 49490 }));
    });

    it('with offset 0 trails from the first tick, as before', async () => {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([openTrade({ stopLoss: 48500, takeProfit: 0 })]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 50000 });
        const loop = new RiskMonitorLoop({ executeExit: jest.fn() } as any, { ...config, trailingStopPositiveOffset: 0 });
        await loop.start();
        loop.stop();
        expect(db.updateTradeRisk).toHaveBeenCalledWith('trade-1', expect.objectContaining({ stopLoss: 49500 }));
    });
});

describe('#4 exchange-side stop loss (STOP_LOSS_LIMIT on Binance)', () => {
    const STOP_ON = { enabled: true, limitBufferPct: 0.005, minReplaceStepPct: 0.001 };

    function stopOrder(overrides: Record<string, unknown> = {}) {
        return {
            symbol: 'BTCUSDT',
            orderId: 555,
            status: 'NEW',
            executedQty: '0',
            cummulativeQuoteQty: '0',
            price: '48257.5',
            origQty: '0.01',
            type: 'STOP_LOSS_LIMIT',
            side: 'SELL',
            stopPrice: '48500',
            ...overrides,
        };
    }

    function protectedTrade(overrides: Record<string, unknown> = {}) {
        return openTrade({
            stopLoss: 48500,
            tags: JSON.stringify({ product: 'SPOT', protectiveOrderIds: [555], positionInitialQuantity: 0.01 }),
            ...overrides,
        });
    }

    function makeEngine(executeMarket = jest.fn(), notifier?: jest.Mock, config = STOP_ON) {
        return new RealTradingEngine(notifier, { executeMarket } as any, undefined, undefined, config);
    }

    beforeEach(() => {
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '1000', locked: '0' },
            { asset: 'BTC', free: '0.01', locked: '0' },
        ]);
        (binanceOrderService.placeStopLossLimitOrder as jest.Mock).mockResolvedValue(stopOrder({ orderId: 556 }));
        (binanceOrderService.cancelOrder as jest.Mock).mockResolvedValue({});
        (db.updateTradeRisk as jest.Mock).mockResolvedValue({});
        (db.updateLiveTradeExecution as jest.Mock).mockResolvedValue({});
    });

    it('places a SELL STOP_LOSS_LIMIT at the stop loss, limit 0.5% below, and records its id', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ stopLoss: 48500 }));

        const result = await makeEngine().syncProtectiveStop('trade-1');

        expect(result).toEqual({ action: 'placed', orderId: 556 });
        expect(binanceOrderService.placeStopLossLimitOrder).toHaveBeenCalledWith('BTCUSDT', 'SELL', 0.01, 48500, 48257.5);
        const tags = JSON.parse((db.updateTradeRisk as jest.Mock).mock.calls.at(-1)[1].tags);
        expect(tags.protectiveOrderIds).toEqual([556]);
        expect(tags.protectiveStop).toEqual(expect.objectContaining({ stopPrice: 48500, limitPrice: 48257.5 }));
    });

    it('leaves a live stop alone when the stop loss has not moved', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(protectedTrade());
        (binanceOrderService.getOrderStatus as jest.Mock).mockResolvedValue(stopOrder());

        expect(await makeEngine().syncProtectiveStop('trade-1')).toEqual({ action: 'unchanged', orderId: 555 });
        expect(binanceOrderService.cancelOrder).not.toHaveBeenCalled();
        expect(binanceOrderService.placeStopLossLimitOrder).not.toHaveBeenCalled();
    });

    it('raises the exchange stop when the trailing stop moved up', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(protectedTrade({ stopLoss: 50490 }));
        (binanceOrderService.getCurrentPrice as jest.Mock).mockResolvedValue(51000);
        (binanceOrderService.getOrderStatus as jest.Mock)
            .mockResolvedValueOnce(stopOrder())
            .mockResolvedValueOnce(stopOrder({ status: 'CANCELED' }));

        const result = await makeEngine().syncProtectiveStop('trade-1');

        expect(result).toEqual({ action: 'replaced', orderId: 556 });
        expect(binanceOrderService.cancelOrder).toHaveBeenCalledWith('BTCUSDT', 555);
        expect(binanceOrderService.placeStopLossLimitOrder)
            .toHaveBeenCalledWith('BTCUSDT', 'SELL', 0.01, 50490, 50490 * 0.995);
    });

    it('books a stop that Binance filled while the bot was away, and closes the trade', async () => {
        const notifier = jest.fn().mockResolvedValue(undefined);
        (db.getTradeById as jest.Mock).mockResolvedValue(protectedTrade());
        (binanceOrderService.getOrderStatus as jest.Mock).mockResolvedValue(
            stopOrder({ status: 'FILLED', executedQty: '0.01', cummulativeQuoteQty: '484.5' }),
        );

        const result = await makeEngine(jest.fn(), notifier).syncProtectiveStop('trade-1');

        expect(result).toEqual({ action: 'filled', orderId: 555 });
        expect(binanceOrderService.placeStopLossLimitOrder).not.toHaveBeenCalled();
        expect(db.updateLiveTradeExecution).toHaveBeenCalledWith('trade-1', expect.objectContaining({
            status: 'CLOSED',
            exitPrice: 48450,
            profit: expect.closeTo(484.5 - 500, 6),
        }));
        expect(notifier).toHaveBeenCalledWith(expect.stringContaining('Stop loss di Binance tereksekusi'), 1);
    });

    it('does not place a stop at or above the market price', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ stopLoss: 50000 }));
        (binanceOrderService.getCurrentPrice as jest.Mock).mockResolvedValue(49900);

        const result = await makeEngine().syncProtectiveStop('trade-1');

        expect(result.action).toBe('skipped');
        expect(binanceOrderService.placeStopLossLimitOrder).not.toHaveBeenCalled();
    });

    it('skips when the position is below Binance minNotional', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ stopLoss: 48500, quantity: 0.0001 }));

        const result = await makeEngine().syncProtectiveStop('trade-1');

        expect(result).toEqual(expect.objectContaining({ action: 'skipped', detail: expect.stringContaining('minNotional') }));
        expect(binanceOrderService.placeStopLossLimitOrder).not.toHaveBeenCalled();
    });

    it('does nothing when disabled', async () => {
        const engine = makeEngine(jest.fn(), undefined, { ...STOP_ON, enabled: false });
        expect(await engine.syncProtectiveStop('trade-1')).toEqual({ action: 'disabled' });
        expect(db.getTradeById).not.toHaveBeenCalled();
    });

    it('exit cancels a live stop first, then sells at market', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(protectedTrade());
        (binanceOrderService.getOrderStatus as jest.Mock)
            .mockResolvedValueOnce(stopOrder())
            .mockResolvedValueOnce(stopOrder({ status: 'CANCELED' }));
        const executeMarket = jest.fn().mockResolvedValue(sellFill(0.01));

        await makeEngine(executeMarket).executeExit('trade-1', 'kill_switch');

        expect(binanceOrderService.cancelOrder).toHaveBeenCalledWith('BTCUSDT', 555);
        expect(executeMarket).toHaveBeenCalledTimes(1);
    });

    it('exit sends no second SELL when the exchange stop already filled', async () => {
        (db.getTradeById as jest.Mock)
            .mockResolvedValueOnce(protectedTrade())
            .mockResolvedValue(protectedTrade({ status: 'CLOSED' }));
        (binanceOrderService.getOrderStatus as jest.Mock).mockResolvedValue(
            stopOrder({ status: 'FILLED', executedQty: '0.01', cummulativeQuoteQty: '484.5' }),
        );
        const executeMarket = jest.fn();

        const result = await makeEngine(executeMarket).executeExit('trade-1', 'stop_loss_triggered');

        expect(executeMarket).not.toHaveBeenCalled();
        expect(binanceOrderService.cancelOrder).not.toHaveBeenCalled();
        expect(result).toEqual(expect.objectContaining({ reason: 'exchange_stop_loss', exitPrice: 48450 }));
    });

    it('exit sells only the rest when the stop filled partly', async () => {
        (db.getTradeById as jest.Mock)
            .mockResolvedValueOnce(protectedTrade())
            // After reconciliation the remainder is open again, with the fill carried.
            .mockResolvedValue(openTrade({
                quantity: 0.004,
                tags: JSON.stringify({
                    product: 'SPOT',
                    protectiveOrderIds: [],
                    positionInitialQuantity: 0.01,
                    realizedExitQuantityCarry: 0.006,
                    realizedExitQuoteCarry: 290.7,
                }),
            }));
        (binanceOrderService.getOrderStatus as jest.Mock)
            .mockResolvedValueOnce(stopOrder({ status: 'PARTIALLY_FILLED', executedQty: '0.006', cummulativeQuoteQty: '290.7' }))
            .mockResolvedValue(stopOrder({ status: 'CANCELED', executedQty: '0.006', cummulativeQuoteQty: '290.7' }));
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'BTC', free: '0.004', locked: '0' },
        ]);
        const executeMarket = jest.fn().mockResolvedValue(sellFill(0.004, { cumulativeQuoteQuantity: 192 }));

        await makeEngine(executeMarket).executeExit('trade-1', 'stop_loss_triggered');

        expect(binanceOrderService.cancelOrder).toHaveBeenCalledWith('BTCUSDT', 555);
        expect(executeMarket).toHaveBeenCalledTimes(1);
        expect(executeMarket).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.004 }));
        expect(db.updateLiveTradeExecution).toHaveBeenLastCalledWith('trade-1', expect.objectContaining({
            status: 'CLOSED',
            exitPrice: expect.closeTo((290.7 + 192) / 0.01, 6),
        }));
    });

    it('a stop sync does not run while an exit for the trade is in progress', async () => {
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ stopLoss: 48500 }));
        const executeMarket = jest.fn(() => new Promise<ExecutionFill>(() => {}));
        const engine = makeEngine(executeMarket);

        void engine.executeExit('trade-1', 'kill_switch');
        expect(await engine.syncProtectiveStop('trade-1')).toEqual({ action: 'skipped', detail: 'exit in progress' });
        expect(binanceOrderService.placeStopLossLimitOrder).not.toHaveBeenCalled();
    });

    it('places the stop right after a live entry', async () => {
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([
            { asset: 'USDT', free: '1000', locked: '0' },
            { asset: 'BTC', free: '0.003', locked: '0' },
        ]);
        (db.getTradeById as jest.Mock).mockResolvedValue(openTrade({ id: 'new-trade', quantity: 0.003, stopLoss: 48500 }));
        const executeMarket = jest.fn().mockResolvedValue({
            ...sellFill(0.003),
            side: 'BUY',
            reduceOnly: false,
            orderId: 100,
        });

        await makeEngine(executeMarket).executeEntry({ userId: 1, symbol: 'BTCUSDT', signal: buySignal, strategy, riskParams });

        expect(binanceOrderService.placeStopLossLimitOrder)
            .toHaveBeenCalledWith('BTCUSDT', 'SELL', 0.003, 48500, 48500 * 0.995);
    });

    it('monitor syncs stops each sweep and skips a trade the exchange stop closed', async () => {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([openTrade({ stopLoss: 49000, takeProfit: 0 })]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 48000 });
        const executeExit = jest.fn().mockResolvedValue({});
        const syncProtectiveStop = jest.fn().mockResolvedValue({ action: 'filled', orderId: 555 });
        const loop = new RiskMonitorLoop({ executeExit, syncProtectiveStop } as any, {
            pollIntervalMs: 1000,
            trailingStopPositive: 0.01,
            circuitBreakerDrawdownPct: 0.9,
        });

        await loop.start();
        loop.stop();

        expect(syncProtectiveStop).toHaveBeenCalledWith('trade-1');
        expect(executeExit).not.toHaveBeenCalled();
    });
});
