/**
 * Per-provider circuit breaker for external market-data sources.
 *
 * CLOSED    -> requests flow; consecutive failures are counted.
 * OPEN      -> after `failureThreshold` consecutive failures the provider is
 *              skipped without a network call until `cooldownMs` has passed.
 * HALF_OPEN -> after the cooldown one trial request is allowed. Success closes
 *              the circuit; failure opens it again for another cooldown.
 */

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ProviderCircuitSnapshot {
    provider: string;
    state: CircuitState;
    consecutiveFailures: number;
    totalFailures: number;
    lastFailureAt: number | null;
}

interface ProviderRecord {
    state: CircuitState;
    consecutiveFailures: number;
    totalFailures: number;
    lastFailureAt: number | null;
    openedAt: number | null;
    trialInFlight: boolean;
}

export interface ProviderCircuitBreakerOptions {
    failureThreshold?: number;
    cooldownMs?: number;
    now?: () => number;
}

export class ProviderCircuitBreaker {
    private readonly failureThreshold: number;
    private readonly cooldownMs: number;
    private readonly now: () => number;
    private readonly records = new Map<string, ProviderRecord>();

    constructor(options: ProviderCircuitBreakerOptions = {}) {
        this.failureThreshold = options.failureThreshold ?? 3;
        this.cooldownMs = options.cooldownMs ?? 5 * 60 * 1000;
        this.now = options.now ?? Date.now;
    }

    /** Returns true if the provider may be called now. */
    canRequest(provider: string): boolean {
        const record = this.record(provider);

        if (record.state === 'CLOSED') return true;

        if (record.state === 'OPEN') {
            const elapsed = this.now() - (record.openedAt ?? 0);
            if (elapsed < this.cooldownMs) return false;
            record.state = 'HALF_OPEN';
            record.trialInFlight = false;
        }

        // HALF_OPEN: allow exactly one trial at a time.
        if (record.trialInFlight) return false;
        record.trialInFlight = true;
        return true;
    }

    recordSuccess(provider: string): void {
        const record = this.record(provider);
        record.state = 'CLOSED';
        record.consecutiveFailures = 0;
        record.openedAt = null;
        record.trialInFlight = false;
    }

    recordFailure(provider: string): void {
        const record = this.record(provider);
        const at = this.now();
        record.totalFailures += 1;
        record.consecutiveFailures += 1;
        record.lastFailureAt = at;
        record.trialInFlight = false;

        if (record.state === 'HALF_OPEN' || record.consecutiveFailures >= this.failureThreshold) {
            record.state = 'OPEN';
            record.openedAt = at;
        }
    }

    getSnapshot(): ProviderCircuitSnapshot[] {
        return Array.from(this.records.entries()).map(([provider, r]) => ({
            provider,
            state: r.state,
            consecutiveFailures: r.consecutiveFailures,
            totalFailures: r.totalFailures,
            lastFailureAt: r.lastFailureAt,
        }));
    }

    private record(provider: string): ProviderRecord {
        let record = this.records.get(provider);
        if (!record) {
            record = {
                state: 'CLOSED',
                consecutiveFailures: 0,
                totalFailures: 0,
                lastFailureAt: null,
                openedAt: null,
                trialInFlight: false,
            };
            this.records.set(provider, record);
        }
        return record;
    }
}
