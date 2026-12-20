/**
 * Qualification gate for live trading: a strategy may open live positions on a
 * symbol only if a fresh long-only backtest of that strategy on that symbol
 * meets minimum thresholds. The live entry signal uses the same strategy code,
 * so this checks the thing that actually trades.
 */
import { BacktestResult, IStrategy } from '../types/strategy';

export interface QualificationCriteria {
    /** false disables the gate (logged as a bypass); only for testing. */
    required: boolean;
    minProfitFactor: number;
    minTrades: number;
    /** Percent, e.g. 20 = 20%. */
    maxDrawdownPct: number;
    lookbackDays: number;
    /** How long a result is reused before the backtest runs again. */
    cacheTtlMs: number;
    /**
     * Stake per trade as a percent of the backtest balance, fixed (not
     * compounding). Live sizing puts about 10% of the balance in a trade
     * (1% risk over a 10% stop), so drawdown is measured at that size.
     */
    stakePct: number;
}

/** Starting balance of every qualification backtest. */
export const QUALIFICATION_BALANCE = 1000;

function positive(value: string | undefined, fallback: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readQualificationCriteria(env: NodeJS.ProcessEnv = process.env): QualificationCriteria {
    return {
        required: String(env.LIVE_REQUIRE_QUALIFICATION ?? 'true').toLowerCase() !== 'false',
        minProfitFactor: positive(env.LIVE_QUAL_MIN_PROFIT_FACTOR, 1.2),
        minTrades: Math.round(positive(env.LIVE_QUAL_MIN_TRADES, 50)),
        maxDrawdownPct: positive(env.LIVE_QUAL_MAX_DRAWDOWN_PCT, 20),
        lookbackDays: Math.round(positive(env.LIVE_QUAL_LOOKBACK_DAYS, 1460)),
        cacheTtlMs: positive(env.LIVE_QUAL_CACHE_HOURS, 24) * 3_600_000,
        stakePct: Math.min(100, positive(env.LIVE_QUAL_STAKE_PCT, 10)),
    };
}

export interface QualificationMetrics {
    trades: number;
    profitFactor: number;
    maxDrawdownPct: number;
    profitPct: number;
    winRatePct: number;
}

export interface QualificationResult {
    qualified: boolean;
    /** True when the gate is disabled and the result was not enforced. */
    bypassed: boolean;
    strategyName: string;
    symbol: string;
    timeframe: string;
    lookbackDays: number;
    checkedAt: string;
    metrics: QualificationMetrics | null;
    failures: string[];
}

export type QualificationBacktestRunner = (
    strategy: IStrategy,
    symbol: string,
    timeframe: string,
    startDate: Date,
    endDate: Date,
) => Promise<BacktestResult>;

/** A shallow copy that cannot short: Spot live trading is long-only, so is its qualification. */
export function longOnlyCopy(strategy: IStrategy, overrides: Partial<IStrategy> = {}): IStrategy {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(strategy)), strategy, overrides) as IStrategy;
    copy.canShort = false;
    return copy;
}

/** Long-only copy with a fixed stake of `stakePct` of QUALIFICATION_BALANCE per trade. */
export function qualificationCopy(strategy: IStrategy, stakePct: number): IStrategy {
    return longOnlyCopy(strategy, { stakeAmount: (QUALIFICATION_BALANCE * stakePct) / 100 });
}

export function evaluateQualification(
    result: Pick<BacktestResult, 'totalTrades' | 'profitFactor' | 'maxDrawdownPct' | 'totalProfitPct' | 'winRate'>,
    criteria: QualificationCriteria,
): { metrics: QualificationMetrics; failures: string[] } {
    const metrics: QualificationMetrics = {
        trades: Number(result.totalTrades) || 0,
        profitFactor: Number(result.profitFactor),
        maxDrawdownPct: Math.abs(Number(result.maxDrawdownPct) || 0),
        profitPct: Number(result.totalProfitPct) || 0,
        winRatePct: Number(result.winRate) || 0,
    };
    const failures: string[] = [];
    if (metrics.trades < criteria.minTrades) {
        failures.push(`trades ${metrics.trades} < ${criteria.minTrades}`);
    }
    if (!(metrics.profitFactor >= criteria.minProfitFactor)) {
        failures.push(`profit factor ${Number.isFinite(metrics.profitFactor) ? metrics.profitFactor.toFixed(2) : metrics.profitFactor} < ${criteria.minProfitFactor}`);
    }
    if (metrics.maxDrawdownPct > criteria.maxDrawdownPct) {
        failures.push(`max drawdown ${metrics.maxDrawdownPct.toFixed(1)}% > ${criteria.maxDrawdownPct}%`);
    }
    if (!(metrics.profitPct > 0)) {
        failures.push(`net profit ${metrics.profitPct.toFixed(2)}% <= 0`);
    }
    return { metrics, failures };
}

export class StrategyQualificationService {
    private readonly cache = new Map<string, QualificationResult>();
    private readonly running = new Map<string, Promise<QualificationResult>>();

    constructor(
        private readonly runBacktest: QualificationBacktestRunner,
        private readonly criteria: QualificationCriteria = readQualificationCriteria(),
        private readonly now: () => number = Date.now,
        private readonly onResult?: (result: QualificationResult, backtest: BacktestResult | null) => Promise<void> | void,
    ) {}

    getCriteria(): QualificationCriteria {
        return { ...this.criteria };
    }

    private key(strategy: IStrategy, symbol: string): string {
        return `${strategy.name}|${symbol.toUpperCase()}|${strategy.timeframe}`;
    }

    /** Last result, if still within the cache TTL. */
    getCached(strategy: IStrategy, symbol: string): QualificationResult | null {
        const cached = this.cache.get(this.key(strategy, symbol));
        if (!cached) return null;
        return this.now() - Date.parse(cached.checkedAt) <= this.criteria.cacheTtlMs ? cached : null;
    }

    /**
     * Returns the cached result while fresh; otherwise runs the backtest.
     * A failed backtest run counts as not qualified (fail closed).
     */
    async qualify(strategy: IStrategy, symbol: string, options: { force?: boolean } = {}): Promise<QualificationResult> {
        const key = this.key(strategy, symbol);
        if (!options.force) {
            const cached = this.getCached(strategy, symbol);
            if (cached) return cached;
        }
        const inFlight = this.running.get(key);
        if (inFlight) return inFlight;

        const run = this.runQualification(strategy, symbol).finally(() => this.running.delete(key));
        this.running.set(key, run);
        const result = await run;
        this.cache.set(key, result);
        return result;
    }

    private async runQualification(strategy: IStrategy, symbol: string): Promise<QualificationResult> {
        const upper = symbol.toUpperCase();
        const endDate = new Date(this.now());
        const startDate = new Date(endDate.getTime() - this.criteria.lookbackDays * 86_400_000);
        const base = {
            strategyName: strategy.name,
            symbol: upper,
            timeframe: strategy.timeframe,
            lookbackDays: this.criteria.lookbackDays,
            checkedAt: endDate.toISOString(),
        };

        let backtest: BacktestResult | null = null;
        let result: QualificationResult;
        try {
            backtest = await this.runBacktest(qualificationCopy(strategy, this.criteria.stakePct), upper, strategy.timeframe, startDate, endDate);
            const { metrics, failures } = evaluateQualification(backtest, this.criteria);
            result = {
                ...base,
                qualified: failures.length === 0 || !this.criteria.required,
                bypassed: failures.length > 0 && !this.criteria.required,
                metrics,
                failures,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result = {
                ...base,
                qualified: !this.criteria.required,
                bypassed: !this.criteria.required,
                metrics: null,
                failures: [`backtest failed: ${message}`],
            };
        }

        try {
            await this.onResult?.(result, backtest);
        } catch {
            // Recording the result is best effort; the decision stands.
        }
        return result;
    }
}

export function formatQualification(result: QualificationResult, criteria: QualificationCriteria): string {
    const m = result.metrics;
    const lines = [
        `${result.qualified ? (result.bypassed ? '⚠️' : '✅') : '❌'} Kualifikasi ${result.strategyName} ${result.symbol} (${result.timeframe}, backtest long-only ${result.lookbackDays} hari, stake ${criteria.stakePct}%)`,
    ];
    if (m) {
        lines.push(
            `Trade: ${m.trades} (min ${criteria.minTrades})`,
            `Profit factor: ${Number.isFinite(m.profitFactor) ? m.profitFactor.toFixed(2) : String(m.profitFactor)} (min ${criteria.minProfitFactor})`,
            `Max drawdown: ${m.maxDrawdownPct.toFixed(1)}% (maks ${criteria.maxDrawdownPct}%)`,
            `Net profit: ${m.profitPct.toFixed(2)}% | Win rate: ${m.winRatePct.toFixed(1)}%`,
        );
    }
    if (result.failures.length) {
        lines.push(`Gagal: ${result.failures.join('; ')}`);
    }
    if (result.bypassed) {
        lines.push('⚠️ LIVE_REQUIRE_QUALIFICATION=false: gerbang dilewati, strategi belum terbukti.');
    }
    return lines.join('\n');
}
