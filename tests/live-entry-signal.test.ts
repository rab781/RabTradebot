/**
 * Finding #2: live entries come from the strategy that /backtest runs (closed
 * candles, news as veto only), behind a backtest qualification gate.
 */
import { LiveEntrySignalService, timeframeToMs } from '../src/services/liveEntrySignal';
import {
    evaluateQualification,
    formatQualification,
    longOnlyCopy,
    readQualificationCriteria,
    StrategyQualificationService,
} from '../src/services/strategyQualification';
import { DataFrame, OHLCVCandle } from '../src/types/dataframe';
import { BacktestResult, IStrategy } from '../src/types/strategy';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 10, 0, 30); // 30 s after the 09:00 candle closed

function candles(count: number, lastOpen = Date.UTC(2026, 11, 20, 9, 0, 0)): OHLCVCandle[] {
    return Array.from({ length: count }, (_, i) => {
        const timestamp = lastOpen - (count - 1 - i) * HOUR;
        return { timestamp, open: 100, high: 101, low: 99, close: 100 + i * 0.01, volume: 10, date: new Date(timestamp) };
    });
}

/** A strategy whose entry column is decided by `enterAt(index, length)`. */
function fakeStrategy(enterAt: (i: number, n: number) => boolean, overrides: Partial<IStrategy> = {}): IStrategy {
    return {
        name: 'FakeStrategy',
        version: '1',
        timeframe: '1h',
        canShort: true,
        stoploss: -0.03,
        minimalRoi: { '0': 0.1 },
        trailingStop: false,
        stakeAmount: 'unlimited',
        maxOpenTrades: 1,
        startupCandleCount: 20,
        processOnlyNewCandles: true,
        useExitSignal: false,
        exitProfitOnly: false,
        exitProfitOffset: 0,
        ignoreRoiIfEntrySignal: false,
        populateIndicators: (df: DataFrame) => df,
        populateEntryTrend: (df: DataFrame) => {
            const n = df.close.length;
            df.enter_long = Array.from({ length: n }, (_, i) => (enterAt(i, n) ? 1 : 0));
            df.enter_tag = Array.from({ length: n }, () => 'tag_long');
            return df;
        },
        populateExitTrend: (df: DataFrame) => df,
        ...overrides,
    } as IStrategy;
}

const lastOnly = (i: number, n: number) => i === n - 1;

function service(data: OHLCVCandle[], news: jest.Mock = jest.fn().mockResolvedValue(null), now = NOW) {
    const fetchClosedCandles = jest.fn().mockResolvedValue(data);
    const svc = new LiveEntrySignalService({ fetchClosedCandles, getNewsSentiment: news, now: () => now });
    return { svc, fetchClosedCandles, news };
}

describe('LiveEntrySignalService', () => {
    it('buys when the strategy marks a long entry on the last closed candle', async () => {
        const { svc, fetchClosedCandles } = service(candles(300));
        const decision = await svc.evaluate(fakeStrategy(lastOnly), 'btcusdt');

        expect(decision.action).toBe('BUY');
        expect(decision.candleTime).toBe(Date.UTC(2026, 11, 20, 9));
        expect(decision.reason).toContain('FakeStrategy long entry (tag_long)');
        expect(fetchClosedCandles).toHaveBeenCalledWith('BTCUSDT', '1h', 300);
    });

    it('holds when the entry signal is on an earlier candle only', async () => {
        const { svc, news } = service(candles(300));
        const decision = await svc.evaluate(fakeStrategy((i, n) => i === n - 2), 'BTCUSDT');

        expect(decision.action).toBe('HOLD');
        expect(news).not.toHaveBeenCalled(); // news is only consulted for a real entry
    });

    it('lets BEARISH news veto an entry, but never starts one', async () => {
        const bearish = service(candles(300), jest.fn().mockResolvedValue('BEARISH'));
        const vetoed = await bearish.svc.evaluate(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(vetoed).toEqual(expect.objectContaining({ action: 'HOLD', newsSentiment: 'BEARISH' }));
        expect(vetoed.reason).toContain('vetoed');

        const bullishNoSignal = service(candles(300), jest.fn().mockResolvedValue('BULLISH'));
        expect((await bullishNoSignal.svc.evaluate(fakeStrategy(() => false), 'BTCUSDT')).action).toBe('HOLD');

        for (const sentiment of [null, 'NEUTRAL', 'BULLISH']) {
            const { svc } = service(candles(300), jest.fn().mockResolvedValue(sentiment));
            expect((await svc.evaluate(fakeStrategy(lastOnly), 'BTCUSDT')).action).toBe('BUY');
        }
    });

    it('holds on stale data and on a candle that has not closed yet', async () => {
        const stale = service(candles(300, Date.UTC(2026, 11, 20, 5)));
        expect((await stale.svc.evaluate(fakeStrategy(lastOnly), 'BTCUSDT')).reason).toContain('stale');

        const forming = service(candles(300, Date.UTC(2026, 11, 20, 10)));
        expect((await forming.svc.evaluate(fakeStrategy(lastOnly), 'BTCUSDT')).reason).toContain('not closed');
    });

    it('holds when there are not enough candles for the strategy', async () => {
        const { svc } = service(candles(15));
        const decision = await svc.evaluate(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(decision.action).toBe('HOLD');
        expect(decision.reason).toContain('not enough');
    });

    it('enters at most once per candle', async () => {
        const data = candles(300);
        const fetchClosedCandles = jest.fn().mockResolvedValue(data);
        let now = NOW;
        const svc = new LiveEntrySignalService({ fetchClosedCandles, now: () => now });
        const strategy = fakeStrategy(lastOnly);

        const first = await svc.evaluate(strategy, 'BTCUSDT');
        svc.markEntered(strategy, 'BTCUSDT', first.candleTime!);
        expect((await svc.evaluate(strategy, 'BTCUSDT')).reason).toContain('already entered');

        fetchClosedCandles.mockResolvedValue(candles(300, Date.UTC(2026, 11, 20, 10)));
        now += HOUR;
        expect((await svc.evaluate(strategy, 'BTCUSDT')).action).toBe('BUY');
    });

    it('rejects unknown timeframes', () => {
        expect(timeframeToMs('5m')).toBe(300_000);
        expect(() => timeframeToMs('7m')).toThrow(/Unsupported/);
    });
});

function backtest(overrides: Partial<BacktestResult> = {}): BacktestResult {
    return {
        trades: [], finalBalance: 1200, totalTrades: 80, profitableTrades: 40, lossTrades: 40,
        totalProfit: 200, totalProfitPct: 20, avgProfit: 2.5, avgProfitPct: 2.5, maxDrawdown: 100,
        maxDrawdownPct: 10, sharpeRatio: 1.5, winRate: 50, avgTradeDuration: 3, bestTrade: null,
        worstTrade: null, calmarRatio: 2, sortinoRatio: 2, profitFactor: 1.6,
        startDate: new Date(), endDate: new Date(), ...overrides,
    };
}

const CRITERIA = {
    required: true, minProfitFactor: 1.2, minTrades: 50, maxDrawdownPct: 20, lookbackDays: 180, cacheTtlMs: 24 * HOUR, stakePct: 10,
};

describe('StrategyQualificationService', () => {
    it('qualifies a strategy that meets every threshold', async () => {
        const run = jest.fn().mockResolvedValue(backtest());
        const svc = new StrategyQualificationService(run, CRITERIA, () => NOW);

        const result = await svc.qualify(fakeStrategy(lastOnly), 'btcusdt');

        expect(result).toEqual(expect.objectContaining({
            qualified: true, bypassed: false, symbol: 'BTCUSDT', timeframe: '1h', failures: [],
        }));
        const [strategyArg, symbolArg, timeframeArg, start, end] = run.mock.calls[0];
        expect(strategyArg.canShort).toBe(false);
        expect(strategyArg.stakeAmount).toBe(100); // fixed 10% of the 1000 backtest balance
        expect([symbolArg, timeframeArg]).toEqual(['BTCUSDT', '1h']);
        expect((end.getTime() - start.getTime()) / 86_400_000).toBe(180);
    });

    it.each([
        [{ profitFactor: 0.7 }, /profit factor 0.70 < 1.2/],
        [{ totalTrades: 12 }, /trades 12 < 50/],
        [{ maxDrawdownPct: 35 }, /max drawdown 35.0% > 20%/],
        [{ totalProfitPct: -3 }, /net profit -3.00% <= 0/],
        [{ profitFactor: Number.NaN }, /profit factor/],
    ])('rejects %o', async (overrides, failure) => {
        const svc = new StrategyQualificationService(jest.fn().mockResolvedValue(backtest(overrides)), CRITERIA, () => NOW);
        const result = await svc.qualify(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(result.qualified).toBe(false);
        expect(result.failures.join('; ')).toMatch(failure);
    });

    it('fails closed when the backtest cannot run', async () => {
        const svc = new StrategyQualificationService(jest.fn().mockRejectedValue(new Error('network down')), CRITERIA, () => NOW);
        const result = await svc.qualify(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(result).toEqual(expect.objectContaining({ qualified: false, metrics: null }));
        expect(result.failures[0]).toContain('network down');
    });

    it('with the gate disabled, lets a failing strategy through but marks it bypassed', async () => {
        const svc = new StrategyQualificationService(
            jest.fn().mockResolvedValue(backtest({ profitFactor: 0.5 })),
            { ...CRITERIA, required: false },
            () => NOW,
        );
        const result = await svc.qualify(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(result).toEqual(expect.objectContaining({ qualified: true, bypassed: true }));
        expect(formatQualification(result, { ...CRITERIA, required: false })).toContain('gerbang dilewati');
    });

    it('reuses a result within the TTL, reruns after it or when forced, and shares a run in flight', async () => {
        let now = NOW;
        const run = jest.fn().mockResolvedValue(backtest());
        const svc = new StrategyQualificationService(run, CRITERIA, () => now);
        const strategy = fakeStrategy(lastOnly);

        await Promise.all([svc.qualify(strategy, 'BTCUSDT'), svc.qualify(strategy, 'BTCUSDT')]);
        expect(run).toHaveBeenCalledTimes(1);

        now += 23 * HOUR;
        await svc.qualify(strategy, 'BTCUSDT');
        expect(run).toHaveBeenCalledTimes(1);

        now += 2 * HOUR;
        expect(svc.getCached(strategy, 'BTCUSDT')).toBeNull();
        await svc.qualify(strategy, 'BTCUSDT');
        expect(run).toHaveBeenCalledTimes(2);

        await svc.qualify(strategy, 'BTCUSDT', { force: true });
        expect(run).toHaveBeenCalledTimes(3);
    });

    it('a strategy that stops qualifying is refused on the next check', async () => {
        let now = NOW;
        const run = jest.fn()
            .mockResolvedValueOnce(backtest())
            .mockResolvedValueOnce(backtest({ profitFactor: 0.9 }));
        const svc = new StrategyQualificationService(run, CRITERIA, () => now);
        const strategy = fakeStrategy(lastOnly);

        expect((await svc.qualify(strategy, 'BTCUSDT')).qualified).toBe(true);
        now += 25 * HOUR;
        expect((await svc.qualify(strategy, 'BTCUSDT')).qualified).toBe(false);
    });

    it('reports each result to the recorder, and a recorder error does not change the decision', async () => {
        const onResult = jest.fn().mockRejectedValue(new Error('db down'));
        const svc = new StrategyQualificationService(jest.fn().mockResolvedValue(backtest()), CRITERIA, () => NOW, onResult);
        const result = await svc.qualify(fakeStrategy(lastOnly), 'BTCUSDT');
        expect(result.qualified).toBe(true);
        expect(onResult).toHaveBeenCalledWith(result, expect.objectContaining({ totalTrades: 80 }));
    });
});

describe('qualification helpers', () => {
    it('longOnlyCopy keeps the class and methods but never shorts, and leaves the original alone', () => {
        class Strat {
            name = 'S';
            canShort = true;
            timeframe = '1h';
            hello() { return `hi ${this.name}`; }
        }
        const original = new Strat();
        const copy = longOnlyCopy(original as unknown as IStrategy) as unknown as Strat;
        expect(copy).toBeInstanceOf(Strat);
        expect(copy.hello()).toBe('hi S');
        expect(copy.canShort).toBe(false);
        expect(original.canShort).toBe(true);
    });

    it('reads thresholds from env with safe defaults', () => {
        expect(readQualificationCriteria({})).toEqual({
            required: true, minProfitFactor: 1.2, minTrades: 50, maxDrawdownPct: 20, lookbackDays: 1460, cacheTtlMs: 24 * HOUR, stakePct: 10,
        });
        expect(readQualificationCriteria({
            LIVE_REQUIRE_QUALIFICATION: 'false', LIVE_QUAL_MIN_PROFIT_FACTOR: '1.5', LIVE_QUAL_MIN_TRADES: '30',
            LIVE_QUAL_MAX_DRAWDOWN_PCT: '15', LIVE_QUAL_LOOKBACK_DAYS: '90', LIVE_QUAL_CACHE_HOURS: '6',
            LIVE_QUAL_STAKE_PCT: '25',
        })).toEqual({
            required: false, minProfitFactor: 1.5, minTrades: 30, maxDrawdownPct: 15, lookbackDays: 90, cacheTtlMs: 6 * HOUR, stakePct: 25,
        });
        expect(readQualificationCriteria({ LIVE_QUAL_MIN_TRADES: '-5', LIVE_QUAL_MIN_PROFIT_FACTOR: 'abc' }))
            .toEqual(expect.objectContaining({ minTrades: 50, minProfitFactor: 1.2 }));
    });

    it('evaluates the BTCUSDT 1h numbers measured earlier as not qualified', () => {
        const { failures } = evaluateQualification(
            { totalTrades: 87, profitFactor: 0.7, maxDrawdownPct: 21.92, totalProfitPct: -13.98, winRate: 27.6 },
            CRITERIA,
        );
        expect(failures).toHaveLength(3); // profit factor, drawdown, net profit
    });
});
