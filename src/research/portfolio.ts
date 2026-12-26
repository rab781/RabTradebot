/** Turns position weights into returns after costs. */

/** Fase 11 rule 3: 0.10% exchange fee plus 0.05% slippage for every unit traded. */
export const RESEARCH_COST = 0.0015;

export interface WeightRun {
    returns: number[];
    /** Sum of the traded fractions of equity. */
    turnover: number;
}

/**
 * weights[t] is decided on the close of day t and earns the move from close t to close t + 1.
 * Between rebalances the weight drifts with the price. A change below `threshold` (relative to the
 * current weight) is skipped to save costs; opening and closing are never skipped.
 */
export function runWeights(closes: number[], weights: number[], cost = RESEARCH_COST, threshold = 0.2): WeightRun {
    if (closes.length !== weights.length) throw new Error('One weight per close is needed');
    const returns = new Array<number>(closes.length).fill(0);
    let current = 0;
    let turnover = 0;
    for (let t = 0; t + 1 < closes.length; t++) {
        const target = weights[t];
        if (target < 0 || target > 1 || !Number.isFinite(target)) throw new Error(`Spot weight must be 0 to 1, got ${target}`);
        let traded = 0;
        if (target === 0 || current === 0 || Math.abs(target - current) > threshold * current) {
            traded = Math.abs(target - current);
            current = target;
        }
        turnover += traded;
        const move = closes[t + 1] / closes[t] - 1;
        returns[t + 1] = current * move - traded * cost;
        current = (current * (1 + move)) / (1 + returns[t + 1]);
    }
    return { returns, turnover };
}

/** Mean return over the coins that have one on each day; days are day numbers since 1970. */
export function equalWeight(series: Map<number, number>[], fromDay: number, toDay: number): number[] {
    const out: number[] = [];
    for (let day = fromDay; day < toDay; day++) {
        const today = series.map((s) => s.get(day)).filter((r): r is number => r !== undefined);
        if (today.length) out.push(today.reduce((a, b) => a + b, 0) / today.length);
    }
    return out;
}
