/** Rolling linear forecasts: every forecast is fitted only on outcomes that were already known. */

/** Least squares through the normal equations. */
export function leastSquares(rows: number[][], y: number[]): number[] {
    const k = rows[0].length;
    const a = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
    rows.forEach((row, r) => {
        for (let i = 0; i < k; i++) {
            for (let j = 0; j < k; j++) a[i][j] += row[i] * row[j];
            a[i][k] += row[i] * y[r];
        }
    });
    for (let i = 0; i < k; i++) {
        let pivot = i;
        for (let r = i + 1; r < k; r++) if (Math.abs(a[r][i]) > Math.abs(a[pivot][i])) pivot = r;
        [a[i], a[pivot]] = [a[pivot], a[i]];
        if (Math.abs(a[i][i]) < 1e-14) throw new Error('Features are collinear');
        for (let r = 0; r < k; r++) {
            if (r === i) continue;
            const f = a[r][i] / a[i][i];
            for (let c = i; c <= k; c++) a[r][c] -= f * a[i][c];
        }
    }
    return a.map((row, i) => row[k] / row[i]);
}

export interface Forecast {
    /** Row the forecast was made on; it is about the row after it. */
    index: number;
    actual: number;
    forecast: number;
    /** Mean outcome of the training window: the simplest honest guess. */
    historicalMean: number;
}

/**
 * features[t] holds what is known at the end of day t, outcome[t] what happened on day t.
 * The forecast made on day t for day t + 1 is trained on the `window` pairs ending with outcome[t].
 */
export function rollingForecast(features: number[][], outcome: number[], window: number, start = window): Forecast[] {
    const out: Forecast[] = [];
    for (let t = Math.max(start, window); t + 1 < outcome.length; t++) {
        const y = outcome.slice(t - window + 1, t + 1);
        const beta = leastSquares(features.slice(t - window, t), y);
        out.push({
            index: t,
            actual: outcome[t + 1],
            forecast: features[t].reduce((sum, x, i) => sum + x * beta[i], 0),
            historicalMean: y.reduce((a, b) => a + b, 0) / window,
        });
    }
    return out;
}

/** 1 - squared error of the forecast / squared error of the benchmark. Above 0 means better. */
export function outOfSampleR2(actual: number[], forecast: number[], benchmark: number[]): number {
    let error = 0;
    let reference = 0;
    actual.forEach((a, i) => {
        error += (a - forecast[i]) ** 2;
        reference += (a - benchmark[i]) ** 2;
    });
    return 1 - error / reference;
}

/** Mean of the last `period` values up to and including each one (shorter at the start). */
export function trailingMean(x: number[], period: number): number[] {
    return x.map((_, i) => {
        const part = x.slice(Math.max(0, i - period + 1), i + 1);
        return part.reduce((a, b) => a + b, 0) / part.length;
    });
}

/**
 * Throws when a signal uses the future: the first values must not change when later data is cut off.
 */
export function assertCausal(signal: (data: number[]) => number[], data: number[], cuts = 5): void {
    const full = signal(data);
    for (let c = 1; c <= cuts; c++) {
        const length = Math.floor((data.length * c) / (cuts + 1));
        const partial = signal(data.slice(0, length));
        for (let i = 0; i < length; i++) {
            if (Math.abs(partial[i] - full[i]) > 1e-9) throw new Error(`Signal at ${i} changes when data after ${length} is removed`);
        }
    }
}
