import { guardAiCall } from '../src/utils/aiCallGuard';
import { ProviderCircuitBreaker } from '../src/services/providerCircuitBreaker';
import { TtlCache, candleTtlMs } from '../src/services/marketDataCache';

describe('F9-9/F9-10 guardAiCall', () => {
    test('reports done with value and duration', async () => {
        const out = await guardAiCall(async () => 42, 1000);
        expect(out.status).toBe('done');
        if (out.status === 'done') {
            expect(out.value).toBe(42);
            expect(out.durationMs).toBeGreaterThanOrEqual(0);
        }
    });

    test('reports timeout when the call exceeds the bound', async () => {
        jest.useFakeTimers();
        try {
            const pending = guardAiCall(() => new Promise<string>(() => undefined), 30_000);
            jest.advanceTimersByTime(30_000);
            const out = await pending;
            expect(out.status).toBe('timeout');
            if (out.status === 'timeout') expect(out.timeoutMs).toBe(30_000);
        } finally {
            jest.useRealTimers();
        }
    });

    test('reports error with the message when the call rejects', async () => {
        const out = await guardAiCall(async () => {
            throw new Error('chutes 503');
        }, 1000);
        expect(out.status).toBe('error');
        if (out.status === 'error') expect(out.error).toBe('chutes 503');
    });

    test('a late rejection after timeout does not raise an unhandled rejection', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        try {
            let rejectLater: (e: Error) => void = () => undefined;
            const pending = guardAiCall(
                () => new Promise<string>((_, reject) => { rejectLater = reject; }),
                1000,
            );
            jest.advanceTimersByTime(1000);
            expect((await pending).status).toBe('timeout');
            rejectLater(new Error('late'));
            await Promise.resolve();
            await new Promise((r) => setImmediate(r));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
            jest.useRealTimers();
        }
    });
});

describe('F9-7 ProviderCircuitBreaker', () => {
    const make = (start = 0) => {
        let t = start;
        const breaker = new ProviderCircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => t });
        return { breaker, advance: (ms: number) => { t += ms; } };
    };

    test('stays closed below the threshold and opens at it', () => {
        const { breaker } = make();
        breaker.recordFailure('yahoo');
        breaker.recordFailure('yahoo');
        expect(breaker.canRequest('yahoo')).toBe(true);
        breaker.recordFailure('yahoo');
        expect(breaker.canRequest('yahoo')).toBe(false);
        expect(breaker.getSnapshot()[0]).toMatchObject({ provider: 'yahoo', state: 'OPEN', totalFailures: 3 });
    });

    test('a success resets consecutive failures', () => {
        const { breaker } = make();
        breaker.recordFailure('av');
        breaker.recordFailure('av');
        breaker.recordSuccess('av');
        breaker.recordFailure('av');
        expect(breaker.canRequest('av')).toBe(true);
        expect(breaker.getSnapshot()[0].consecutiveFailures).toBe(1);
    });

    test('after cooldown allows exactly one trial; success closes the circuit', () => {
        const { breaker, advance } = make();
        ['a', 'a', 'a'].forEach(() => breaker.recordFailure('p'));
        advance(1000);
        expect(breaker.canRequest('p')).toBe(true);
        expect(breaker.canRequest('p')).toBe(false); // second trial blocked while in flight
        breaker.recordSuccess('p');
        expect(breaker.getSnapshot()[0].state).toBe('CLOSED');
        expect(breaker.canRequest('p')).toBe(true);
    });

    test('a failed trial reopens the circuit for a new cooldown', () => {
        const { breaker, advance } = make();
        ['a', 'a', 'a'].forEach(() => breaker.recordFailure('p'));
        advance(1000);
        expect(breaker.canRequest('p')).toBe(true);
        breaker.recordFailure('p');
        expect(breaker.getSnapshot()[0].state).toBe('OPEN');
        expect(breaker.canRequest('p')).toBe(false);
        advance(999);
        expect(breaker.canRequest('p')).toBe(false);
        advance(1);
        expect(breaker.canRequest('p')).toBe(true);
    });

    test('providers are isolated from each other', () => {
        const { breaker } = make();
        ['x', 'x', 'x'].forEach(() => breaker.recordFailure('x'));
        expect(breaker.canRequest('x')).toBe(false);
        expect(breaker.canRequest('y')).toBe(true);
    });
});

describe('F9-12 TtlCache and F9-13 TTL policy', () => {
    test('returns data before expiry and null after', () => {
        let t = 0;
        const cache = new TtlCache<string>(() => t);
        cache.set('BTCUSDT|1h|100', 'candles', 1000);
        t = 999;
        expect(cache.get('BTCUSDT|1h|100')).toBe('candles');
        t = 1000;
        expect(cache.get('BTCUSDT|1h|100')).toBeNull();
        expect(cache.stats().entries).toBe(0);
    });

    test('hit rate counts hits over all lookups', () => {
        const cache = new TtlCache<number>();
        cache.set('k', 1, 60_000);
        cache.get('k');
        cache.get('k');
        cache.get('missing');
        expect(cache.stats()).toMatchObject({ hits: 2, misses: 1, hitRate: 2 / 3 });
    });

    test('clear removes one key or all keys and reports the count', () => {
        const cache = new TtlCache<number>();
        cache.set('a', 1, 60_000);
        cache.set('b', 2, 60_000);
        expect(cache.clear('a')).toBe(1);
        expect(cache.get('a')).toBeNull();
        expect(cache.clear()).toBe(1);
        expect(cache.stats().entries).toBe(0);
    });

    test('candle TTL follows the agreed policy', () => {
        expect(candleTtlMs('1h')).toBe(5 * 60_000);
        expect(candleTtlMs('4h')).toBe(5 * 60_000);
        expect(candleTtlMs('1d')).toBe(30 * 60_000);
        expect(candleTtlMs('5m')).toBe(60_000);
    });
});
