import {
    TradingViewService,
    orderProviders,
    withTimeout,
    PROVIDER_PREFERENCE_TTL_MS,
    PROVIDER_TIMEOUT_MS,
} from '../src/services/TradingViewService';
import { PublicCryptoService } from '../src/services/publicCryptoService';
import { TtlCache } from '../src/services/marketDataCache';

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

function makeService() {
    return new TradingViewService({ theme: 'dark', interval: '1h', symbol: 'BTCUSDT', containerId: 'c' });
}

describe('F9-8 provider order', () => {
    test('Binance is the first provider in the default chain', async () => {
        const service = makeService();
        const calls: string[] = [];
        jest.spyOn(service as any, 'getBinanceData').mockImplementation(async () => {
            calls.push('binance');
            return frame(40);
        });
        jest.spyOn(service as any, 'getYahooFinanceData').mockImplementation(async () => {
            calls.push('yahoo');
            return frame(40);
        });

        await service.getMarketData('BTCUSDT', '1h');

        expect(calls).toEqual(['binance']);
    });
});

describe('F9-6 per-symbol provider preference', () => {
    test('orderProviders moves a fresh preference to the front', () => {
        const providers = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
        const now = 1_000_000;
        const ordered = orderProviders(providers, { name: 'c', at: now - 1000 }, now);
        expect(ordered.map((p) => p.name)).toEqual(['c', 'a', 'b']);
    });

    test('orderProviders keeps the default order when the preference is stale', () => {
        const providers = [{ name: 'a' }, { name: 'b' }];
        const now = 1_000_000;
        const ordered = orderProviders(providers, { name: 'b', at: now - PROVIDER_PREFERENCE_TTL_MS }, now);
        expect(ordered.map((p) => p.name)).toEqual(['a', 'b']);
    });

    test('orderProviders keeps the default order when there is no preference', () => {
        const providers = [{ name: 'a' }, { name: 'b' }];
        expect(orderProviders(providers, undefined, 0).map((p) => p.name)).toEqual(['a', 'b']);
    });

    test('the provider that succeeded last is tried first on the next call', async () => {
        const service = makeService();
        const calls: string[] = [];
        jest.spyOn(service as any, 'getBinanceData').mockImplementation(async () => {
            calls.push('binance');
            throw new Error('binance down');
        });
        jest.spyOn(service as any, 'getYahooFinanceData').mockImplementation(async () => {
            calls.push('yahoo');
            return frame(40);
        });

        await service.getMarketData('ETHUSDT', '1h');
        calls.length = 0;
        await service.getMarketData('ETHUSDT', '1h');

        expect(calls[0]).toBe('yahoo');
    });
});

describe('F9-5 provider timeout', () => {
    test('the cap is 5 seconds', () => {
        expect(PROVIDER_TIMEOUT_MS).toBe(5000);
    });

    test('withTimeout rejects when the promise is slower than the limit', async () => {
        jest.useFakeTimers();
        try {
            const pending = withTimeout(new Promise<never>(() => undefined), 5000, 'binance');
            const assertion = expect(pending).rejects.toThrow('binance timed out after 5000ms');
            jest.advanceTimersByTime(5000);
            await assertion;
        } finally {
            jest.useRealTimers();
        }
    });

    test('withTimeout resolves with the value when it arrives in time', async () => {
        await expect(withTimeout(Promise.resolve(42), 5000, 'x')).resolves.toBe(42);
    });

    test('a hanging provider is skipped and the next one answers', async () => {
        jest.useFakeTimers();
        try {
            const service = makeService();
            jest.spyOn(service as any, 'getBinanceData').mockImplementation(() => new Promise<never>(() => undefined));
            jest.spyOn(service as any, 'getYahooFinanceData').mockResolvedValue(frame(40));

            const pending = service.getMarketData('SOLUSDT', '1h');
            await jest.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
            const result = await pending;

            expect(result).not.toBeNull();
            expect(result!.close.length).toBe(40);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('F9-15 cache clearing', () => {
    test('TtlCache.clearMatching removes only matching keys', () => {
        const cache = new TtlCache<number>();
        cache.set('BTCUSDT|1h|168', 1, 60_000);
        cache.set('BTCUSDT|ticker', 2, 60_000);
        cache.set('ETHUSDT|1h|168', 3, 60_000);

        expect(cache.clearMatching((k) => k.startsWith('BTCUSDT|'))).toBe(2);
        expect(cache.get('ETHUSDT|1h|168')).toBe(3);
        expect(cache.get('BTCUSDT|ticker')).toBeNull();
    });

    test('clearCaches(symbol) removes that symbol only, and clearCaches() removes everything', () => {
        const service = new PublicCryptoService();
        const candles = (service as any).candleCache as TtlCache<any[]>;
        const tickers = (service as any).tickerCache as TtlCache<any>;
        candles.set('BTCUSDT|1h|168', [], 60_000);
        tickers.set('BTCUSDT|ticker', {}, 60_000);
        candles.set('ETHUSDT|1h|168', [], 60_000);

        expect(service.clearCaches('btcusdt')).toBe(2);
        expect(candles.get('ETHUSDT|1h|168')).not.toBeNull();

        expect(service.clearCaches()).toBe(1);
        expect(candles.stats().entries).toBe(0);
    });
});
