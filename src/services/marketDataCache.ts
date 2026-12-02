/**
 * Small in-memory TTL cache for expensive market-data fetches.
 * No external store is needed at this stage.
 */

export interface CacheStats {
    hits: number;
    misses: number;
    entries: number;
    hitRate: number;
}

export class TtlCache<T> {
    private readonly store = new Map<string, { data: T; expiry: number }>();
    private hits = 0;
    private misses = 0;

    constructor(private readonly now: () => number = Date.now) {}

    get(key: string): T | null {
        const entry = this.store.get(key);
        if (!entry || this.now() >= entry.expiry) {
            if (entry) this.store.delete(key);
            this.misses += 1;
            return null;
        }
        this.hits += 1;
        return entry.data;
    }

    set(key: string, data: T, ttlMs: number): void {
        this.store.set(key, { data, expiry: this.now() + ttlMs });
    }

    /** Remove one key, or every key when no key is given. Returns entries removed. */
    clear(key?: string): number {
        if (key === undefined) {
            const count = this.store.size;
            this.store.clear();
            return count;
        }
        return this.store.delete(key) ? 1 : 0;
    }

    /** Remove every key that matches the predicate. Returns entries removed. */
    clearMatching(predicate: (key: string) => boolean): number {
        let removed = 0;
        for (const key of Array.from(this.store.keys())) {
            if (predicate(key)) {
                this.store.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    stats(): CacheStats {
        const lookups = this.hits + this.misses;
        return {
            hits: this.hits,
            misses: this.misses,
            entries: this.store.size,
            hitRate: lookups === 0 ? 0 : this.hits / lookups,
        };
    }
}

/** TTL policy for candlestick data, in milliseconds. */
export function candleTtlMs(interval: string): number {
    switch (interval) {
        case '1h':
        case '4h':
            return 5 * 60 * 1000;
        case '1d':
            return 30 * 60 * 1000;
        default:
            return 60 * 1000;
    }
}
