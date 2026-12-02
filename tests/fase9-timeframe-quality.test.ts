import { resolveCandleLimit, ADAPTIVE_CANDLE_LIMITS, BINANCE_MAX_KLINES } from '../src/services/publicCryptoService';
import { yahooRangeForInterval, TradingViewService, MIN_PROVIDER_CANDLES } from '../src/services/TradingViewService';
import { assertEnoughCandles, MIN_SR_CANDLES } from '../src/services/advancedAnalyzer';

function frame(n: number): any {
    return {
        date: Array.from({ length: n }, () => new Date(0)),
        open: Array(n).fill(1),
        high: Array(n).fill(1),
        low: Array(n).fill(1),
        close: Array(n).fill(1),
        volume: Array(n).fill(1),
    };
}

describe('F9-3 adaptive candle limit', () => {
    test('uses the per-interval table when no limit is requested', () => {
        expect(resolveCandleLimit('1d')).toBe(ADAPTIVE_CANDLE_LIMITS['1d']);
        expect(resolveCandleLimit('1d')).toBe(365);
        expect(resolveCandleLimit('5m')).toBe(288);
        expect(resolveCandleLimit('1m')).toBe(500);
    });

    test('keeps an explicit limit from the caller', () => {
        expect(resolveCandleLimit('1h', 200)).toBe(200);
        expect(resolveCandleLimit('4h', 100)).toBe(100);
    });

    test('unknown interval falls back to 100 when no limit is given', () => {
        expect(resolveCandleLimit('2w')).toBe(100);
    });

    test('never exceeds the Binance maximum', () => {
        expect(resolveCandleLimit('1h', 5000)).toBe(BINANCE_MAX_KLINES);
        expect(BINANCE_MAX_KLINES).toBe(1000);
    });
});

describe('F9-4 timeframe 1d data quality', () => {
    test('Yahoo range covers a full year of daily bars', () => {
        expect(yahooRangeForInterval('1d')).toBe('1y');
    });

    test('intraday intervals get a range that covers enough bars', () => {
        expect(yahooRangeForInterval('1h')).toBe('60d');
        expect(yahooRangeForInterval('5m')).toBe('60d');
    });

    test('unknown interval gets a sensible default range', () => {
        expect(yahooRangeForInterval('weird')).toBe('1mo');
    });

    test('a provider returning a single candle is skipped in favour of the next one', async () => {
        const service = new TradingViewService({
            theme: 'dark',
            interval: '1d',
            symbol: 'BTCUSDT',
            containerId: 'c',
        });
        jest.spyOn(service as any, 'getBinanceData').mockResolvedValue(frame(1));
        jest.spyOn(service as any, 'getYahooFinanceData').mockResolvedValue(frame(40));
        jest.spyOn(service as any, 'getAlphaVantageData').mockRejectedValue(new Error('no key'));

        const result = await service.getMarketData('BTCUSDT', '1d');

        expect(result).not.toBeNull();
        expect(result!.close.length).toBe(40);
    });

    test('a provider with enough candles is returned directly', async () => {
        const service = new TradingViewService({
            theme: 'dark',
            interval: '1d',
            symbol: 'BTCUSDT',
            containerId: 'c',
        });
        const binance = jest.spyOn(service as any, 'getBinanceData').mockResolvedValue(frame(MIN_PROVIDER_CANDLES));
        const yahoo = jest.spyOn(service as any, 'getYahooFinanceData');

        const result = await service.getMarketData('BTCUSDT', '1d');

        expect(result!.close.length).toBe(MIN_PROVIDER_CANDLES);
        expect(binance).toHaveBeenCalledTimes(1);
        expect(yahoo).not.toHaveBeenCalled();
    });
});

describe('F9-2 minimum candle threshold for support/resistance', () => {
    test('minimum is 30 candles', () => {
        expect(MIN_SR_CANDLES).toBe(30);
    });

    test('throws a descriptive error below the minimum', () => {
        expect(() => assertEnoughCandles(29)).toThrow(
            'Insufficient data: only 29 candles available, minimum 30 required'
        );
    });

    test('does not throw at or above the minimum', () => {
        expect(() => assertEnoughCandles(30)).not.toThrow();
        expect(() => assertEnoughCandles(100)).not.toThrow();
    });
});
