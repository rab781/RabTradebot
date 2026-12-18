/**
 * Account-level risk limits for live Spot trading.
 *
 * Two limits, both measured on mark-to-market equity (USDT plus the current
 * value of the bot's open positions), so capital moved into a position does
 * not count as a loss and an open position's loss does:
 *
 *   - Daily loss: equity versus the first equity seen in the current UTC day.
 *     Breaching it halts NEW entries until the next UTC midnight.
 *   - Drawdown (circuit breaker): equity versus the highest equity seen.
 *     Breaching it halts NEW entries until an operator resumes, and the risk
 *     monitor closes open positions.
 *
 * A kill switch halts entries until an operator resumes.
 *
 * State is persisted per user (peak, day start, halt), so a restart does not
 * reset the limits. Deposits and withdrawals move equity too: after one,
 * resume to re-baseline.
 */
import { db } from './databaseService';

export interface RiskStateStore {
    get(userId: number, key: string): Promise<string | undefined | null>;
    set(userId: number, key: string, value: string): Promise<void>;
}

export class InMemoryRiskStateStore implements RiskStateStore {
    private readonly values = new Map<string, string>();

    async get(userId: number, key: string): Promise<string | undefined> {
        return this.values.get(`${userId}|${key}`);
    }

    async set(userId: number, key: string, value: string): Promise<void> {
        this.values.set(`${userId}|${key}`, value);
    }
}

/** Persists risk state in the UserPreference table. */
export const dbRiskStateStore: RiskStateStore = {
    get: (userId, key) => db.getUserPreference(userId, key),
    set: async (userId, key, value) => {
        await db.setUserPreference(userId, key, value);
    },
};

export interface LiveRiskLimits {
    /** 0.05 = halt new entries after a 5% loss within one UTC day. */
    maxDailyLossPct: number;
    /** 0.15 = circuit breaker at 15% below peak equity. */
    maxDrawdownPct: number;
}

export type RiskHaltReason = 'daily_loss' | 'circuit_breaker' | 'kill_switch';

export interface RiskHalt {
    reason: RiskHaltReason;
    /** ISO time the halt started. */
    at: string;
    /** ISO time the halt ends by itself, or null when an operator must resume. */
    until: string | null;
    detail?: string;
}

export interface RiskEvaluation {
    equity: number;
    peakEquity: number;
    dayStartEquity: number;
    dailyLossPct: number;
    drawdownPct: number;
    dailyLossBreached: boolean;
    drawdownBreached: boolean;
    halt: RiskHalt | null;
    /** True only on the evaluation that created the halt. */
    newlyHalted: boolean;
}

export class LiveTradingHaltedError extends Error {
    constructor(public readonly halt: RiskHalt) {
        super(`Live trading halted (${halt.reason})${halt.detail ? `: ${halt.detail}` : ''}`);
        this.name = 'LiveTradingHaltedError';
    }
}

export const RISK_KEYS = {
    peak: 'risk.peakEquity',
    dayStart: 'risk.dayStart',
    halt: 'risk.halt',
} as const;

function readFraction(raw: string | undefined, fallback: number): number {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
}

export function readLiveRiskLimits(env: NodeJS.ProcessEnv = process.env): LiveRiskLimits {
    return {
        maxDailyLossPct: readFraction(env.LIVE_MAX_DAILY_LOSS_PCT, 0.05),
        maxDrawdownPct: readFraction(env.LIVE_MAX_DRAWDOWN_PCT, 0.15),
    };
}

export function utcDateKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

export function nextUtcMidnight(ms: number): Date {
    const d = new Date(ms);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

function formatPct(value: number): string {
    return `${(value * 100).toFixed(2)}%`;
}

export class LiveRiskGuard {
    constructor(
        private readonly store: RiskStateStore,
        private readonly limits: LiveRiskLimits,
        private readonly now: () => number = Date.now,
    ) {}

    getLimits(): LiveRiskLimits {
        return { ...this.limits };
    }

    /** The halt in force, or null. A timed halt past its end counts as none. */
    async getActiveHalt(userId: number): Promise<RiskHalt | null> {
        const raw = await this.store.get(userId, RISK_KEYS.halt);
        if (!raw) return null;
        let halt: RiskHalt;
        try {
            halt = JSON.parse(raw) as RiskHalt;
        } catch {
            return null;
        }
        if (!halt || !halt.reason) return null;
        if (halt.until && Date.parse(halt.until) <= this.now()) return null;
        return halt;
    }

    async halt(userId: number, reason: RiskHaltReason, until: Date | null, detail?: string): Promise<RiskHalt> {
        const halt: RiskHalt = {
            reason,
            at: new Date(this.now()).toISOString(),
            until: until ? until.toISOString() : null,
            ...(detail && { detail }),
        };
        await this.store.set(userId, RISK_KEYS.halt, JSON.stringify(halt));
        return halt;
    }

    /**
     * Operator resume: clears the halt and the peak and day baselines, so the
     * next evaluation starts from the equity at that moment.
     */
    async resume(userId: number): Promise<void> {
        await this.store.set(userId, RISK_KEYS.halt, '');
        await this.store.set(userId, RISK_KEYS.peak, '');
        await this.store.set(userId, RISK_KEYS.dayStart, '');
    }

    async evaluate(userId: number, equity: number): Promise<RiskEvaluation> {
        if (!Number.isFinite(equity) || equity < 0) {
            throw new Error(`Invalid account equity for risk evaluation: ${equity}`);
        }
        const nowMs = this.now();

        const today = utcDateKey(nowMs);
        let dayStart = this.parseDayStart(await this.store.get(userId, RISK_KEYS.dayStart));
        if (!dayStart || dayStart.date !== today) {
            dayStart = { date: today, equity };
            await this.store.set(userId, RISK_KEYS.dayStart, JSON.stringify(dayStart));
        }

        const storedPeak = Number(await this.store.get(userId, RISK_KEYS.peak));
        let peak = Number.isFinite(storedPeak) && storedPeak > 0 ? storedPeak : 0;
        if (equity > peak) {
            peak = equity;
            await this.store.set(userId, RISK_KEYS.peak, String(peak));
        }

        const dailyLossPct = dayStart.equity > 0 ? Math.max(0, (dayStart.equity - equity) / dayStart.equity) : 0;
        const drawdownPct = peak > 0 ? Math.max(0, (peak - equity) / peak) : 0;
        const dailyLossBreached = dailyLossPct >= this.limits.maxDailyLossPct;
        const drawdownBreached = drawdownPct >= this.limits.maxDrawdownPct;

        let halt = await this.getActiveHalt(userId);
        let newlyHalted = false;

        // The circuit breaker replaces a weaker daily halt, never a kill switch.
        if (drawdownBreached && (!halt || halt.reason === 'daily_loss')) {
            halt = await this.halt(
                userId,
                'circuit_breaker',
                null,
                `drawdown ${formatPct(drawdownPct)} >= ${formatPct(this.limits.maxDrawdownPct)} from peak ${peak.toFixed(2)}`,
            );
            newlyHalted = true;
        } else if (dailyLossBreached && !halt) {
            halt = await this.halt(
                userId,
                'daily_loss',
                nextUtcMidnight(nowMs),
                `daily loss ${formatPct(dailyLossPct)} >= ${formatPct(this.limits.maxDailyLossPct)}`,
            );
            newlyHalted = true;
        }

        return {
            equity,
            peakEquity: peak,
            dayStartEquity: dayStart.equity,
            dailyLossPct,
            drawdownPct,
            dailyLossBreached,
            drawdownBreached,
            halt,
            newlyHalted,
        };
    }

    /** Evaluates, then throws LiveTradingHaltedError when a halt is in force. */
    async assertEntryAllowed(userId: number, equity: number): Promise<RiskEvaluation> {
        const evaluation = await this.evaluate(userId, equity);
        if (evaluation.halt) {
            throw new LiveTradingHaltedError(evaluation.halt);
        }
        return evaluation;
    }

    private parseDayStart(raw: string | undefined | null): { date: string; equity: number } | null {
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            const equity = Number(parsed?.equity);
            if (typeof parsed?.date !== 'string' || !Number.isFinite(equity) || equity < 0) return null;
            return { date: parsed.date, equity };
        } catch {
            return null;
        }
    }
}

export const liveRiskGuard = new LiveRiskGuard(dbRiskStateStore, readLiveRiskLimits());
