/** Statistics shared by the Fase 11 experiments. Returns are simple daily returns; 365 days a year. */

export const DAYS_PER_YEAR = 365;

export const mean = (x: number[]): number => x.reduce((a, b) => a + b, 0) / x.length;

export function std(x: number[]): number {
    const m = mean(x);
    return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / x.length);
}

/** Sharpe ratio per day (not annualised); 0 when the returns never move. */
export function dailySharpe(returns: number[]): number {
    const s = returns.length ? std(returns) : 0;
    return s > 0 ? mean(returns) / s : 0;
}

export interface Performance {
    days: number;
    cagr: number;
    volatility: number;
    sharpe: number;
    /** Largest fall from a peak, as a negative fraction. */
    maxDrawdown: number;
}

export function performance(returns: number[]): Performance {
    if (!returns.length) throw new Error('No returns to measure');
    let equity = 1;
    let peak = 1;
    let maxDrawdown = 0;
    for (const r of returns) {
        equity *= 1 + r;
        peak = Math.max(peak, equity);
        maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
    }
    return {
        days: returns.length,
        cagr: Math.max(equity, 0) ** (DAYS_PER_YEAR / returns.length) - 1,
        volatility: std(returns) * Math.sqrt(DAYS_PER_YEAR),
        sharpe: dailySharpe(returns) * Math.sqrt(DAYS_PER_YEAR),
        maxDrawdown,
    };
}

/**
 * The same returns at a constant position size that gives them the target's volatility.
 * Compare a sized strategy with this, or trading smaller looks like skill.
 */
export function matchVolatility(returns: number[], target: number[]): number[] {
    const own = std(returns);
    const k = own > 0 ? std(target) / own : 0;
    return returns.map((r) => r * k);
}

/** t-statistic of the mean of an autocorrelated series (Newey-West). */
export function neweyWestT(x: number[], lags = 10): number {
    const n = x.length;
    const m = mean(x);
    const e = x.map((v) => v - m);
    const autocovariance = (lag: number): number => {
        let sum = 0;
        for (let i = lag; i < n; i++) sum += e[i] * e[i - lag];
        return sum / n;
    };
    let variance = autocovariance(0);
    for (let l = 1; l <= Math.min(lags, n - 1); l++) variance += 2 * (1 - l / (lags + 1)) * autocovariance(l);
    return variance > 0 ? m / Math.sqrt(variance / n) : 0;
}

/** Small seeded generator (mulberry32), so an experiment gives the same interval every run. */
export function seededRandom(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** 95% interval of the annual Sharpe of `a` minus that of `b`, resampling blocks of the same days for both. */
export function sharpeDifferenceInterval(
    a: number[],
    b: number[],
    { samples = 1500, block = 20, seed = 1 } = {}
): [number, number] {
    if (a.length !== b.length) throw new Error('Both return series must cover the same days');
    const n = a.length;
    const random = seededRandom(seed);
    const differences: number[] = [];
    for (let s = 0; s < samples; s++) {
        const ra: number[] = [];
        const rb: number[] = [];
        while (ra.length < n) {
            const start = Math.floor(random() * n);
            for (let k = 0; k < block && ra.length < n; k++) {
                ra.push(a[(start + k) % n]);
                rb.push(b[(start + k) % n]);
            }
        }
        differences.push((dailySharpe(ra) - dailySharpe(rb)) * Math.sqrt(DAYS_PER_YEAR));
    }
    differences.sort((x, y) => x - y);
    return [differences[Math.floor(samples * 0.025)], differences[Math.ceil(samples * 0.975) - 1]];
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26, error below 2e-7). */
export function normalCdf(z: number): number {
    const x = Math.abs(z) / Math.SQRT2;
    const t = 1 / (1 + 0.3275911 * x);
    const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
    const upper = 0.5 * poly * Math.exp(-x * x);
    return z >= 0 ? 1 - upper : upper;
}

/** Inverse of normalCdf by bisection. */
export function normalQuantile(p: number): number {
    if (!(p > 0 && p < 1)) throw new Error('Probability must be between 0 and 1');
    let low = -10;
    let high = 10;
    for (let i = 0; i < 80; i++) {
        const mid = (low + high) / 2;
        if (normalCdf(mid) < p) low = mid;
        else high = mid;
    }
    return (low + high) / 2;
}

/**
 * Deflated Sharpe Ratio (Bailey & López de Prado, 2014): the probability that the true Sharpe is above
 * the best one expected from `trials` strategies without any skill. More trials lower it.
 * `trialSharpes` are the daily Sharpes of the logged trials. Their spread is never taken to be smaller
 * than the noise of a single estimate, because a few similar trials would hide the luck involved.
 */
export function deflatedSharpe(returns: number[], trials: number, trialSharpes: number[] = []): number {
    const n = returns.length;
    const sd = n ? std(returns) : 0;
    if (n < 3 || sd === 0) return 0;
    const count = Math.max(1, trials, trialSharpes.length);
    const m = mean(returns);
    const skew = mean(returns.map((r) => ((r - m) / sd) ** 3));
    const kurtosis = mean(returns.map((r) => ((r - m) / sd) ** 4));
    const sr = m / sd;

    const spread = Math.max(trialSharpes.length > 1 ? std(trialSharpes) : 0, 1 / Math.sqrt(n));
    const euler = 0.5772156649;
    const luck =
        count === 1
            ? 0
            : spread * ((1 - euler) * normalQuantile(1 - 1 / count) + euler * normalQuantile(1 - 1 / (count * Math.E)));
    const variance = 1 - skew * sr + ((kurtosis - 1) / 4) * sr * sr;
    return variance > 0 ? normalCdf(((sr - luck) * Math.sqrt(n - 1)) / Math.sqrt(variance)) : 0;
}
