/**
 * F8-22: backtest jobs started from the web dashboard.
 *
 * Jobs run one at a time (a 4-year backtest downloads thousands of candles and
 * keeps the CPU busy), in submission order. State lives in memory: a restart
 * forgets jobs, but every finished run is also saved to BacktestResult.
 */
import { randomUUID } from 'crypto';

export type BacktestJobPhase = 'queued' | 'downloading' | 'backtesting' | 'saving' | 'done' | 'failed';

export interface BacktestJobRequest {
    symbol: string;
    days: number;
}

export interface BacktestJobSummary {
    strategy: string;
    timeframe: string;
    startDate: string;
    endDate: string;
    totalTrades: number;
    winRate: number; // percent
    profitFactor: number | null;
    totalProfit: number;
    totalProfitPct: number;
    maxDrawdownPct: number;
    sharpeRatio: number | null;
    startingBalance: number;
    finalBalance: number;
    /** Balance after each closed trade, starting from the starting balance. */
    equityCurve: Array<{ time: string; equity: number }>;
}

export interface BacktestJob {
    id: string;
    symbol: string;
    days: number;
    phase: BacktestJobPhase;
    queuedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    /** Jobs ahead of this one while queued, otherwise 0. */
    position: number;
    error: string | null;
    summary: BacktestJobSummary | null;
}

export type BacktestJobRunner = (
    request: BacktestJobRequest,
    report: (phase: 'downloading' | 'backtesting' | 'saving') => void
) => Promise<BacktestJobSummary>;

export const MIN_DAYS = 7;
export const MAX_DAYS = 1460;
const SYMBOL_RE = /^[A-Z0-9]{5,20}$/;

/** Validates a request body. Returns the request or an error message for a 400. */
export function parseBacktestRequest(body: unknown): BacktestJobRequest | { error: string } {
    const raw = (body ?? {}) as { symbol?: unknown; days?: unknown };
    const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
    if (!SYMBOL_RE.test(symbol)) return { error: 'symbol must be 5-20 letters or digits, for example BTCUSDT' };
    const days = typeof raw.days === 'number' ? raw.days : Number.parseInt(String(raw.days ?? ''), 10);
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
        return { error: `days must be a whole number from ${MIN_DAYS} to ${MAX_DAYS}` };
    }
    return { symbol, days };
}

export interface BacktestJobQueueOptions {
    /** Most jobs waiting at once; more are refused. */
    maxQueued?: number;
    /** Finished jobs kept for status lookups. */
    keepFinished?: number;
    now?: () => number;
}

export class BacktestJobQueue {
    private readonly jobs = new Map<string, BacktestJob>();
    private readonly waiting: string[] = [];
    private running: string | null = null;
    private readonly maxQueued: number;
    private readonly keepFinished: number;
    private readonly now: () => number;

    constructor(private readonly runner: BacktestJobRunner, options: BacktestJobQueueOptions = {}) {
        this.maxQueued = options.maxQueued ?? 3;
        this.keepFinished = options.keepFinished ?? 20;
        this.now = options.now ?? Date.now;
    }

    submit(request: BacktestJobRequest): { ok: true; job: BacktestJob } | { ok: false; error: string } {
        if (this.waiting.length >= this.maxQueued) {
            return { ok: false, error: `${this.waiting.length} backtests are already waiting. Try again when one finishes.` };
        }
        const job: BacktestJob = {
            id: randomUUID(),
            symbol: request.symbol,
            days: request.days,
            phase: 'queued',
            queuedAt: new Date(this.now()).toISOString(),
            startedAt: null,
            finishedAt: null,
            position: 0,
            error: null,
            summary: null,
        };
        this.jobs.set(job.id, job);
        this.waiting.push(job.id);
        this.pump();
        return { ok: true, job: this.view(job.id)! };
    }

    /** A copy of the job, with its current queue position. */
    get(id: string): BacktestJob | null {
        return this.view(id);
    }

    /** Most recent first. */
    list(): BacktestJob[] {
        return [...this.jobs.keys()].reverse().map((id) => this.view(id)!);
    }

    private view(id: string): BacktestJob | null {
        const job = this.jobs.get(id);
        if (!job) return null;
        const index = this.waiting.indexOf(id);
        return {
            ...job,
            position: index < 0 ? 0 : index + (this.running ? 1 : 0),
            summary: job.summary ? { ...job.summary, equityCurve: [...job.summary.equityCurve] } : null,
        };
    }

    private pump(): void {
        if (this.running || this.waiting.length === 0) return;
        const id = this.waiting.shift()!;
        const job = this.jobs.get(id)!;
        this.running = id;
        job.startedAt = new Date(this.now()).toISOString();
        job.phase = 'downloading';

        // Run on a later tick so submit() returns the queued job first.
        setImmediate(() => {
            this.runner({ symbol: job.symbol, days: job.days }, (phase) => {
                job.phase = phase;
            })
                .then((summary) => {
                    job.summary = summary;
                    job.phase = 'done';
                })
                .catch((error: unknown) => {
                    job.error = error instanceof Error ? error.message : String(error);
                    job.phase = 'failed';
                })
                .finally(() => {
                    job.finishedAt = new Date(this.now()).toISOString();
                    this.running = null;
                    this.prune();
                    this.pump();
                });
        });
    }

    private prune(): void {
        const finished = [...this.jobs.values()].filter((j) => j.phase === 'done' || j.phase === 'failed');
        const excess = finished.length - this.keepFinished;
        for (let i = 0; i < excess; i++) this.jobs.delete(finished[i].id);
    }
}

/** Balance after each closed trade, in close order, starting from `startingBalance`. */
export function equityFromTrades(
    trades: Array<{ closeDate?: Date | string; profit?: number }>,
    startingBalance: number
): Array<{ time: string; equity: number }> {
    let equity = startingBalance;
    return trades
        .filter((t) => t.closeDate && Number.isFinite(t.profit))
        .map((t) => ({ time: new Date(t.closeDate as Date | string), profit: t.profit as number }))
        .sort((a, b) => a.time.getTime() - b.time.getTime())
        .map((t) => {
            equity += t.profit;
            return { time: t.time.toISOString(), equity };
        });
}
