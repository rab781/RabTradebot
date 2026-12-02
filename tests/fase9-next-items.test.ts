import { selectStableParams } from '../src/services/strategyOptimizer';
import { coingeckoIdFor, COINGECKO_INTERVAL_DAYS } from '../src/services/TradingViewService';
import { MIN_CHART_CANDLES } from '../src/services/imageChartService';

describe('F5-2 stable parameter selection', () => {
    test('picks the candidate with the highest mean score across windows', () => {
        const result = selectStableParams([
            { params: { a: 1 }, scores: [2, 0, 0] }, // mean 0.67, best in one window only
            { params: { a: 2 }, scores: [1, 1, 1] }, // mean 1, steady
        ]);
        expect(result).toEqual({ a: 2 });
    });

    test('ignores candidates that have no scores', () => {
        const result = selectStableParams([
            { params: { a: 1 }, scores: [] },
            { params: { a: 2 }, scores: [-1] },
        ]);
        expect(result).toEqual({ a: 2 });
    });

    test('keeps the earlier candidate on a tie', () => {
        const result = selectStableParams([
            { params: { a: 1 }, scores: [1, 1] },
            { params: { a: 2 }, scores: [1, 1] },
        ]);
        expect(result).toEqual({ a: 1 });
    });

    test('returns null when nothing has a score', () => {
        expect(selectStableParams([])).toBeNull();
    });
});

describe('F9-8 CoinGecko provider', () => {
    test('maps trading pairs to CoinGecko ids', () => {
        expect(coingeckoIdFor('BTCUSDT')).toBe('bitcoin');
        expect(coingeckoIdFor('xrpusdt')).toBe('ripple');
    });

    test('returns null for an asset it does not know instead of guessing', () => {
        expect(coingeckoIdFor('FOOUSDT')).toBeNull();
    });

    test('serves only 4h, because the free OHLC endpoint has no clean daily granularity', () => {
        expect(Object.keys(COINGECKO_INTERVAL_DAYS)).toEqual(['4h']);
    });
});

describe('F9-2 chart watermark threshold', () => {
    test('matches the minimum used for support/resistance', () => {
        expect(MIN_CHART_CANDLES).toBe(30);
    });
});
