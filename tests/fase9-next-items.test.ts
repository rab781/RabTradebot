import { selectStableParams } from '../src/services/strategyOptimizer';
import { coingeckoIdFor, COINGECKO_INTERVAL_DAYS } from '../src/services/TradingViewService';
import { MIN_CHART_CANDLES } from '../src/services/imageChartService';
import axios from 'axios';
import { dropUnclosedCandles, PublicCryptoService, TRADES_TTL_MS } from '../src/services/publicCryptoService';

jest.mock('axios');

describe('F9-12 recent trades cache', () => {
    test('a second call within the TTL does not hit Binance again', async () => {
        const get = jest.fn().mockResolvedValue({ data: [{ id: 1, price: '0.9' }] });
        (axios as any).get = get;
        const svc = new PublicCryptoService();
        const first = await svc.getRecentTrades('XRPUSDT', 500);
        const second = await svc.getRecentTrades('XRPUSDT', 500);
        expect(first).toEqual(second);
        expect(get).toHaveBeenCalledTimes(1);
        expect(TRADES_TTL_MS).toBe(30000);
    });
});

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

describe('candle close filter', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0);
    const closed = [0, 1, 2].map((i) => [Date.UTC(2026, 11, 2, 4 * i), '1', '2', '0.5', '1.5', '10', Date.UTC(2026, 11, 2, 4 * i + 3, 59, 59, 999)]);
    const forming = [Date.UTC(2026, 11, 3, 8), '1', '2', '0.5', '1.5', '10', Date.UTC(2026, 11, 3, 11, 59, 59, 999) + 60 * 60 * 1000];

    test('removes the candle whose close time is still in the future', () => {
        const out = dropUnclosedCandles([...closed, forming], now);
        expect(out).toHaveLength(3);
        expect(out).toEqual(closed);
    });

    test('keeps rows that carry no close time', () => {
        expect(dropUnclosedCandles([[1, '1', '1', '1', '1']], now)).toHaveLength(1);
    });
});

describe('F9-2 chart watermark threshold', () => {
    test('matches the minimum used for support/resistance', () => {
        expect(MIN_CHART_CANDLES).toBe(30);
    });
});
