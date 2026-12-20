import { BacktestEngine } from '../src/services/backtestEngine';
import { liveBacktestConfig } from '../src/services/liveBacktestConfig';
import { DataFrame, OHLCVCandle } from '../src/types/dataframe';
import { IStrategy } from '../src/types/strategy';

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 0, 1);

function candles(n: number): OHLCVCandle[] {
    return Array.from({ length: n }, (_, i) => {
        const timestamp = START + i * HOUR;
        const close = 100 + i;
        return { timestamp, open: close, high: close, low: close, close, volume: 1_000, date: new Date(timestamp) };
    });
}

/** Signals an entry on every candle and an exit only on the given one. */
function alwaysEnter(exitIndex: number): IStrategy {
    const signals = (frame: DataFrame): DataFrame => {
        const n = frame.close.length;
        return {
            ...frame,
            enter_long: new Array<number>(n).fill(1),
            enter_short: new Array<number>(n).fill(0),
            exit_long: Array.from({ length: n }, (_, i) => (i === exitIndex ? 1 : 0)),
            exit_short: new Array<number>(n).fill(0),
            enter_tag: new Array<string>(n).fill('test'),
            exit_tag: new Array<string>(n).fill('test'),
        };
    };
    return {
        name: 'AlwaysEnter',
        version: '1.0.0',
        timeframe: '1h',
        canShort: false,
        stoploss: -0.5,
        minimalRoi: {},
        trailingStop: false,
        stakeAmount: 100,
        maxOpenTrades: 1,
        startupCandleCount: 0,
        processOnlyNewCandles: false,
        useExitSignal: true,
        exitProfitOnly: false,
        exitProfitOffset: 0,
        ignoreRoiIfEntrySignal: false,
        populateIndicators: (frame) => frame,
        populateEntryTrend: signals,
        populateExitTrend: signals,
    };
}

describe('liveBacktestConfig', () => {
    const config = liveBacktestConfig({
        strategyName: 'TrendBreakoutStrategy',
        timeframe: '4h',
        startDate: new Date('2024-12-20T05:00:00Z'),
        endDate: new Date('2026-12-20T05:00:00Z'),
        startingBalance: 1000,
    });

    it('allows one open position, like live entries for a symbol', () => {
        expect(config.maxOpenTrades).toBe(1);
    });

    it('keeps the live stake, fees and balance', () => {
        expect(config).toMatchObject({
            strategy: 'TrendBreakoutStrategy',
            timeframe: '4h',
            timerange: '2024-12-20..2026-12-20',
            stakeAmount: 100,
            startingBalance: 1000,
            dryRunWallet: 1000,
            feeOpen: 0.001,
            feeClose: 0.001,
            enableProtections: false,
        });
    });

    it('never holds two positions of the same symbol in a backtest', async () => {
        const engine = new BacktestEngine(
            alwaysEnter(5),
            liveBacktestConfig({ strategyName: 'AlwaysEnter', timeframe: '1h', startDate: new Date(START), endDate: new Date(START + 20 * HOUR), startingBalance: 1000 })
        );
        const result = await engine.runBacktest(candles(12));

        const spans = result.trades.map((t) => [new Date(t.openDate).getTime(), t.closeDate ? new Date(t.closeDate).getTime() : Infinity]);
        expect(spans.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < spans.length; i++) {
            // The next trade opens no earlier than the previous one closed.
            expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
        }
    });
});
