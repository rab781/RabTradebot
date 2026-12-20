/**
 * TrendBreakoutStrategy and the live plumbing it needs to trade like its
 * backtest: no take profit, no trailing, and exits from its own signal.
 */
jest.mock('../src/services/databaseService', () => ({
    db: {
        countOpenLiveTrades: jest.fn(),
        saveTrade: jest.fn(),
        getTradeById: jest.fn(),
        getOpenLiveTrades: jest.fn(),
        updateTradeRisk: jest.fn(),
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
    },
}));

import { BacktestEngine } from '../src/services/backtestEngine';
import { binanceOrderService } from '../src/services/binanceOrderService';
import { db } from '../src/services/databaseService';
import { LiveEntrySignalService } from '../src/services/liveEntrySignal';
import { RealTradingEngine } from '../src/services/realTradingEngine';
import { RiskMonitorLoop } from '../src/services/riskMonitorLoop';
import { qualificationCopy, readQualificationCriteria } from '../src/services/strategyQualification';
import { liveExitPolicy } from '../src/strategies/exitPolicy';
import { getStrategyByName, resolveLiveStrategy } from '../src/strategies/registry';
import { emaSeries, priorMax, priorMin, TrendBreakoutStrategy } from '../src/strategies/TrendBreakoutStrategy';
import { DataFrame, OHLCVCandle } from '../src/types/dataframe';
import { IStrategy } from '../src/types/strategy';

const H4 = 4 * 3_600_000;
const META = { pair: 'BTCUSDT', timeframe: '4h', stake_currency: 'USDT' };

/** A small strategy (short channels/EMA) so hand-built price paths stay readable. */
const small = () => new TrendBreakoutStrategy({ entryChannel: 3, exitChannel: 3, trendEma: 5 });

function frame(closes: number[], highs = closes, lows = closes): DataFrame {
    return { open: closes, high: highs, low: lows, close: closes, volume: closes.map(() => 1), date: closes.map((_, i) => new Date(i * H4)) };
}

function run(strategy: TrendBreakoutStrategy, df: DataFrame): DataFrame {
    return strategy.populateExitTrend(strategy.populateEntryTrend(strategy.populateIndicators(df, META), META), META);
}

describe('TrendBreakoutStrategy', () => {
    it('has the risk settings live trading reads: 10% stop, no TP, no trailing, signal exits, long only', () => {
        const s = new TrendBreakoutStrategy();
        expect([s.timeframe, s.stoploss, s.canShort, s.trailingStop, s.useExitSignal]).toEqual(['4h', -0.10, false, false, true]);
        expect(s.minimalRoi).toEqual({});
        expect(s.startupCandleCount).toBe(210);
        expect(liveExitPolicy(s)).toEqual({ takeProfit: false, trailing: false, exitSignal: true });
    });

    it('indicator helpers: EMA seeded by the mean, channels exclude the current candle', () => {
        expect(emaSeries([1, 2, 3, 4], 3)).toEqual([NaN, NaN, 2, 3]);
        expect(priorMax([5, 1, 2, 9, 3], 2)).toEqual([NaN, NaN, 5, 2, 9]);
        expect(priorMin([5, 1, 2, 9, 3], 2)).toEqual([NaN, NaN, 1, 1, 2]);
    });

    it('enters on a close above the prior channel high while above the EMA, exits on a close below the prior channel low', () => {
        //            0   1   2   3   4   5    6    7    8   9
        const closes = [10, 10, 10, 10, 10, 10, 12, 12.5, 13, 9];
        const df = run(small(), frame(closes));
        expect(df.enter_long).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 1, 0]);
        expect((df.enter_tag as string[])[6]).toBe('breakout_3');
        expect(df.exit_long).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        expect((df.exit_tag as string[])[9]).toBe('channel_low_3');
    });

    it('does not buy a breakout below the trend EMA', () => {
        // Long decline, then a bounce above the 3-candle high that is still under the EMA.
        const closes = [30, 28, 26, 24, 22, 20, 16, 15, 14.5, 16.5];
        const df = run(small(), frame(closes));
        expect((df.close as number[])[9]).toBeGreaterThan(priorMax(closes, 3)[9]);
        expect((df.enter_long as number[])[9]).toBe(0);
    });

    it('runs on the real BacktestEngine: buys the breakout, sells on the channel break, no ROI exits', async () => {
        const s = small();
        s.stakeAmount = 100;
        s.stoploss = -0.5; // keep the disaster stop out of the way of the signal exit
        // 16 flat candles cover the warm-up (startupCandleCount 15).
        const closes = [...Array(16).fill(10), 12, 13, 14, 15, 16, 11, 11, 11];
        const candles: OHLCVCandle[] = closes.map((c, i) => ({
            timestamp: i * H4, open: c, high: c, low: c, close: c, volume: 1, date: new Date(i * H4),
        }));
        const result = await new BacktestEngine(s, {
            strategy: s.name, timerange: '', timeframe: '4h', maxOpenTrades: 1, stakeAmount: 100, startingBalance: 1000,
            feeOpen: 0.001, feeClose: 0.001, enableProtections: false, dryRunWallet: 1000,
        }).runBacktest(candles);

        expect(result.totalTrades).toBe(1);
        const trade = result.trades[0];
        expect(trade.openRate).toBe(13); // signal at close of candle 16, filled at candle 17
        expect(trade.closeRate).toBe(11); // exit signal at candle 21, filled at candle 22
        expect(trade.exitReason).toBe('exit_signal');
    });
});

describe('strategy registry and exit policy', () => {
    it('defaults live trading to the trend breakout and rejects unknown names', () => {
        expect(resolveLiveStrategy({}).name).toBe('TrendBreakoutStrategy');
        expect(() => resolveLiveStrategy({ LIVE_STRATEGY: 'Nope' })).toThrow(/Unknown LIVE_STRATEGY/);
        expect(getStrategyByName('TrendBreakoutStrategy')).toBe(getStrategyByName('TrendBreakoutStrategy'));
        expect(getStrategyByName('legacy-news')).toBeUndefined();
    });

    it('keeps the old live behaviour for strategies with ROI and trailing, and for unknown trades', () => {
        expect(liveExitPolicy({ minimalRoi: { '0': 0.1 }, trailingStop: true, useExitSignal: false } as unknown as IStrategy))
            .toEqual({ takeProfit: true, trailing: true, exitSignal: false });
        expect(liveExitPolicy(undefined)).toEqual({ takeProfit: true, trailing: true, exitSignal: false });
    });

    it('qualification backtests stake a fixed 10% of their balance, over four years by default', () => {
        const criteria = readQualificationCriteria({});
        expect(criteria.lookbackDays).toBe(1460);
        expect(criteria.stakePct).toBe(10);
        const original = new TrendBreakoutStrategy();
        const copy = qualificationCopy(original, criteria.stakePct);
        expect(copy.stakeAmount).toBe(100);
        expect(original.stakeAmount).toBe('unlimited');
        expect(copy).toBeInstanceOf(TrendBreakoutStrategy);
    });
});

describe('LiveEntrySignalService.evaluateExit', () => {
    // Exit column is 1 on the last candle only when `exitNow` is true.
    const exitStrategy = (exitNow: () => boolean): IStrategy => ({
        name: 'ExitTest', version: '1', timeframe: '4h', canShort: false, stoploss: -0.1, minimalRoi: {},
        trailingStop: false, stakeAmount: 'unlimited', maxOpenTrades: 1, startupCandleCount: 5,
        processOnlyNewCandles: true, useExitSignal: true, exitProfitOnly: false, exitProfitOffset: 0, ignoreRoiIfEntrySignal: false,
        populateIndicators: (df) => df,
        populateEntryTrend: (df) => df,
        populateExitTrend: (df) => {
            const n = df.close.length;
            df.exit_long = Array.from({ length: n }, (_, i) => (i === n - 1 && exitNow() ? 1 : 0));
            df.exit_tag = Array.from({ length: n }, () => 'channel_low_20');
            return df;
        },
    });

    const lastOpen = Date.UTC(2026, 11, 20, 4); // 04:00 candle closes 08:00
    const candlesTo = (open: number): OHLCVCandle[] => Array.from({ length: 300 }, (_, i) => {
        const t = open - (299 - i) * H4;
        return { timestamp: t, open: 1, high: 1, low: 1, close: 1, volume: 1, date: new Date(t) };
    });

    it('exits on the last closed candle that finished after the entry, and checks each candle once', async () => {
        let now = lastOpen + H4 + 60_000;
        const fetchClosedCandles = jest.fn().mockResolvedValue(candlesTo(lastOpen));
        const svc = new LiveEntrySignalService({ fetchClosedCandles, now: () => now });
        let signal = false;
        const strategy = exitStrategy(() => signal);
        const entry = new Date(lastOpen + 3_600_000); // entered during the 04:00 candle

        expect(await svc.evaluateExit(strategy, 'btcusdt', 't1', entry)).toEqual(expect.objectContaining({ exit: false }));
        expect(fetchClosedCandles).toHaveBeenCalledWith('BTCUSDT', '4h', 300);

        signal = true;
        now += 10 * 60_000; // same candle: no refetch, no new decision
        expect(await svc.evaluateExit(strategy, 'BTCUSDT', 't1', entry)).toEqual(expect.objectContaining({ exit: false, skipped: true }));
        expect(fetchClosedCandles).toHaveBeenCalledTimes(1);

        now = lastOpen + 2 * H4 + 60_000; // next candle closed
        fetchClosedCandles.mockResolvedValue(candlesTo(lastOpen + H4));
        const decision = await svc.evaluateExit(strategy, 'BTCUSDT', 't1', entry);
        expect(decision.exit).toBe(true);
        expect(decision.reason).toContain('ExitTest exit signal (channel_low_20)');
        expect(fetchClosedCandles).toHaveBeenCalledTimes(2);
    });

    it('ignores a signal on a candle that closed before the entry', async () => {
        const svc = new LiveEntrySignalService({ fetchClosedCandles: jest.fn().mockResolvedValue(candlesTo(lastOpen)), now: () => lastOpen + H4 + 60_000 });
        const decision = await svc.evaluateExit(exitStrategy(() => true), 'BTCUSDT', 't1', new Date(lastOpen + H4 + 30_000));
        expect(decision).toEqual(expect.objectContaining({ exit: false, reason: 'no candle has closed since the entry' }));
    });

    it('retries on the next call when data is stale instead of marking the candle checked', async () => {
        const fetchClosedCandles = jest.fn().mockResolvedValue(candlesTo(lastOpen - 4 * H4));
        const svc = new LiveEntrySignalService({ fetchClosedCandles, now: () => lastOpen + H4 + 60_000 });
        expect((await svc.evaluateExit(exitStrategy(() => true), 'BTCUSDT', 't1', new Date(0))).reason).toContain('stale');
        await svc.evaluateExit(exitStrategy(() => true), 'BTCUSDT', 't1', new Date(0));
        expect(fetchClosedCandles).toHaveBeenCalledTimes(2);
    });
});

function openTrade(overrides: Record<string, unknown> = {}) {
    return {
        id: 'trade-1', userId: 1, symbol: 'BTCUSDT', side: 'BUY', entryPrice: 50000, quantity: 0.01,
        status: 'LIVE_OPEN', stopLoss: 45000, takeProfit: 0, strategyName: 'TrendBreakoutStrategy',
        entryTime: new Date(0), tags: JSON.stringify({ product: 'SPOT', protectiveOrderIds: [] }),
        ...overrides,
    };
}

describe('RiskMonitorLoop with per-strategy exits', () => {
    const config = { pollIntervalMs: 1000, trailingStopPositive: 0.01, trailingStopPositiveOffset: 0.02, circuitBreakerDrawdownPct: 0.9 };

    beforeEach(() => {
        jest.clearAllMocks();
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([{ asset: 'USDT', free: '100000', locked: '0' }]);
    });

    async function tickOnce(price: number, wire: (loop: RiskMonitorLoop) => void) {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([openTrade()]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: price });
        const executeExit = jest.fn().mockResolvedValue({});
        const notifier = jest.fn();
        const loop = new RiskMonitorLoop({ executeExit } as any, config, notifier);
        wire(loop);
        await loop.start();
        loop.stop();
        return { executeExit, notifier };
    }

    it('does not trail the stop of a strategy without trailing, even far in profit', async () => {
        await tickOnce(60000, (loop) => loop.setExitPolicyResolver(() => ({ trailing: false, exitSignal: false })));
        expect(db.updateTradeRisk).not.toHaveBeenCalled();
    });

    it('still trails trades whose strategy uses trailing', async () => {
        await tickOnce(60000, (loop) => loop.setExitPolicyResolver(() => ({ trailing: true, exitSignal: false })));
        expect(db.updateTradeRisk).toHaveBeenCalledWith('trade-1', expect.objectContaining({ stopLoss: 59400 }));
    });

    it('closes the trade on the strategy exit signal and tells the user', async () => {
        const provider = jest.fn().mockResolvedValue({ exit: true, reason: 'TrendBreakoutStrategy exit signal (channel_low_20)' });
        const { executeExit, notifier } = await tickOnce(52000, (loop) => {
            loop.setExitPolicyResolver(() => ({ trailing: false, exitSignal: true }));
            loop.setExitSignalProvider(provider);
        });
        expect(provider).toHaveBeenCalledWith(expect.objectContaining({ id: 'trade-1' }));
        expect(executeExit).toHaveBeenCalledWith('trade-1', 'strategy_exit_signal');
        expect(notifier).toHaveBeenCalledWith(expect.stringContaining('Sinyal exit strategi BTCUSDT'), 1);
    });

    it('does not ask for a signal exit when the strategy has none, or when the stop already fired', async () => {
        const provider = jest.fn().mockResolvedValue({ exit: true, reason: 'x' });
        await tickOnce(52000, (loop) => {
            loop.setExitPolicyResolver(() => ({ trailing: false, exitSignal: false }));
            loop.setExitSignalProvider(provider);
        });
        expect(provider).not.toHaveBeenCalled();

        const { executeExit } = await tickOnce(44000, (loop) => {
            loop.setExitPolicyResolver(() => ({ trailing: false, exitSignal: true }));
            loop.setExitSignalProvider(provider);
        });
        expect(provider).not.toHaveBeenCalled();
        expect(executeExit).toHaveBeenCalledTimes(1);
        expect(executeExit).toHaveBeenCalledWith('trade-1', 'stop_loss_triggered');
    });

    it('a failing signal provider does not stop the stop-loss checks of other trades', async () => {
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([openTrade(), openTrade({ id: 'trade-2', stopLoss: 53000 })]);
        (binanceOrderService.getAllPrices as jest.Mock).mockResolvedValue({ BTCUSDT: 52000 });
        const executeExit = jest.fn().mockResolvedValue({});
        const loop = new RiskMonitorLoop({ executeExit } as any, config);
        loop.setExitPolicyResolver(() => ({ trailing: false, exitSignal: true }));
        loop.setExitSignalProvider(jest.fn().mockRejectedValue(new Error('api down')));
        await loop.start();
        loop.stop();
        expect(executeExit).toHaveBeenCalledWith('trade-2', 'stop_loss_triggered');
    });
});

describe('RealTradingEngine entry for a strategy without take profit', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (binanceOrderService.isConfigured as jest.Mock).mockReturnValue(true);
        (binanceOrderService.getSymbolInfo as jest.Mock).mockResolvedValue({ minQty: 0.00001, maxQty: 1000, stepSize: 0.00001, minNotional: 5, tickSize: 0.01 });
        (binanceOrderService.getCurrentPrice as jest.Mock).mockResolvedValue(50000);
        (binanceOrderService.roundToStepSize as jest.Mock).mockImplementation((q: number) => q);
        (binanceOrderService.getAccountBalance as jest.Mock).mockResolvedValue([{ asset: 'USDT', free: '1000', locked: '0' }]);
        (db.countOpenLiveTrades as jest.Mock).mockResolvedValue(0);
        (db.getOpenLiveTrades as jest.Mock).mockResolvedValue([]);
        (db.saveTrade as jest.Mock).mockResolvedValue({ id: 'new-trade' });
    });

    async function enter(strategy: IStrategy) {
        const executeMarket = jest.fn().mockResolvedValue({
            product: 'SPOT', symbol: 'BTCUSDT', side: 'BUY', reduceOnly: false, orderId: 100, status: 'FILLED',
            requestedQuantity: 0.002, executedQuantity: 0.002, cumulativeQuoteQuantity: 100, averageFillPrice: 50000,
            requiresReconciliation: false,
        });
        const engine = new RealTradingEngine(undefined, { executeMarket } as any, undefined, undefined, { enabled: false, limitBufferPct: 0.005, minReplaceStepPct: 0.001 });
        await engine.executeEntry({
            userId: 1, symbol: 'BTCUSDT', strategy,
            signal: { action: 'BUY', price: 0, stopLoss: 0, takeProfit: 0, confidence: 0.6, reason: 't', text: 't' },
            riskParams: {
                riskPerTrade: 0.01, maxPositionSize: 0.15, minPositionSize: 0.01, maxOpenTrades: 1,
                stopLossPctFallback: Math.abs(strategy.stoploss), expectedWinRate: 0.52, rewardRiskRatio: 2,
            },
        });
        return { saved: (db.saveTrade as jest.Mock).mock.calls[0][0], executeMarket };
    }

    it('stores no take profit and a 10% stop, sizing the position at ~10% of the balance', async () => {
        const { saved, executeMarket } = await enter(new TrendBreakoutStrategy());
        expect(saved).toEqual(expect.objectContaining({ strategyName: 'TrendBreakoutStrategy', takeProfit: 0, stopLoss: 45000 }));
        // 1% risk of 1000 over a 5000 stop distance = 0.002 BTC = 100 USDT.
        expect(executeMarket).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.002 }));
    });

    it('still sets a take profit for strategies with a ROI target', async () => {
        const withRoi = Object.assign(new TrendBreakoutStrategy(), { minimalRoi: { '0': 0.1 } });
        const { saved } = await enter(withRoi);
        expect(saved.takeProfit).toBeCloseTo(50000 + 5000 * 2, 6);
    });
});
