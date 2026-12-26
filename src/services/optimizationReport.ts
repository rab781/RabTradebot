/**
 * Text sections for the /optimize Telegram reply (Fase 5).
 * Pure functions: they take results and return strings, so they can be tested
 * without running a backtest.
 */
import { WFOResult, MonteCarloResult, ParetoPoint, ParetoResult } from './strategyOptimizer';
import { StrategyOptimizationResult, Trade } from '../types/strategy';

/** Telegram replies are capped at 4096 characters; keep each section short. */
export const MAX_SECTION_CHARS = 1200;

function clip(text: string): string {
    return text.length <= MAX_SECTION_CHARS ? text : `${text.slice(0, MAX_SECTION_CHARS - 3)}...`;
}

/** F5-3 / F5-4: per-window WFO results and the stable parameter set. */
export function formatWfoSection(wfo: WFOResult): string {
    const windows = wfo.windows
        .map((w) =>
            `W${w.window} [${w.backtestResult.tags?.join(',') ?? wfoWindowTag(w.window)}]: ` +
            `IS=${w.inSampleScore.toFixed(2)} OOS=${w.outOfSampleScore.toFixed(2)} ratio=${w.stabilityRatio.toFixed(2)}`
        )
        .join('\n');
    const params = Object.entries(wfo.bestStableParams)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ');
    return clip(
        `🔁 WALK-FORWARD (${wfo.windows.length} windows)\n` +
            `${windows}\n` +
            `Avg stability (OOS/IS): ${wfo.avgStabilityRatio.toFixed(2)}\n` +
            `Stable params: ${params || '-'}`
    );
}

/** F5-10: Monte Carlo percentiles in plain language. */
export function formatMonteCarloSection(mc: MonteCarloResult, tradeCount: number): string {
    if (tradeCount === 0) {
        return '🎲 MONTE CARLO: no trades to simulate';
    }
    return clip(
        `🎲 MONTE CARLO (${mc.simulations} shuffles, ${tradeCount} trades)\n` +
            `Profit P5 / median / P95: ${mc.profitDistribution.p5.toFixed(2)} / ` +
            `${mc.profitDistribution.median.toFixed(2)} / ${mc.profitDistribution.p95.toFixed(2)}\n` +
            `Max DD P50 / P95: ${mc.drawdownDistribution.median.toFixed(2)}% / ${mc.drawdownDistribution.p95.toFixed(2)}%\n` +
            `In 95% of scenarios, max drawdown < ${mc.drawdownDistribution.p95.toFixed(1)}%.\n` +
            `In the worst 5% of scenarios, profit = ${mc.profitDistribution.p5.toFixed(2)}.`
    );
}

/** The profit factor is Infinity when no trade lost. */
function formatProfitFactor(value: number): string {
    return Number.isFinite(value) ? value.toFixed(2) : 'no losses';
}

/** F5-11: the non-dominated set, ranked by return. */
export function formatParetoSection(pareto: ParetoResult, top: number = 3): string {
    const ranked = [...pareto.frontier].sort((a, b) => b.objectives.returnPct - a.objectives.returnPct);
    // Different parameters can give exactly the same trades: show each outcome once.
    const seen = new Set<string>();
    const distinct = ranked.filter((p) => {
        const key = Object.values(p.objectives).join('|');
        return !seen.has(key) && seen.add(key);
    });
    const lines = distinct.slice(0, top).map((p, i) => {
        const o = p.objectives;
        return (
            `${i + 1}. return=${o.returnPct.toFixed(2)}% dd=${o.drawdownPct.toFixed(2)}% ` +
            `win=${o.winRate.toFixed(1)}% PF=${formatProfitFactor(o.profitFactor)}`
        );
    });
    return clip(
        `📈 PARETO FRONTIER (${pareto.frontierSize} of ${pareto.allPoints.length} non-dominated)\n` +
            (lines.length ? lines.join('\n') : 'no frontier points')
    );
}

/** F5-8: how many evaluations each method used and what it reached. */
export function formatEfficiencySection(gridScore: number, gridEvals: number, bayesScore: number, bayesEvals: number): string {
    const change = gridScore === 0 ? 0 : ((bayesScore - gridScore) / Math.abs(gridScore)) * 100;
    return clip(
        `⚙️ BAYESIAN (TPE) vs GRID\n` +
            `Grid: ${gridEvals} evals, best score ${gridScore.toFixed(4)}\n` +
            `TPE: ${bayesEvals} evals, best score ${bayesScore.toFixed(4)} (${change >= 0 ? '+' : ''}${change.toFixed(1)}%)`
    );
}

/** F5-8: the evaluation at which a method first reached `target`, or null when it never did. */
export function evaluationsToReach(results: StrategyOptimizationResult[], target: number): number | null {
    let first: number | null = null;
    for (const r of results) {
        if (r.evaluation === undefined || r.score < target) continue;
        if (first === null || r.evaluation < first) first = r.evaluation;
    }
    return first;
}

/** F5-8: evaluations each method needed for the best score that both of them reached. */
export function formatSameScoreLine(grid: StrategyOptimizationResult[], bayes: StrategyOptimizationResult[]): string {
    if (!grid.length || !bayes.length) return '';
    const best = (rows: StrategyOptimizationResult[]) => rows.reduce((max, r) => Math.max(max, r.score), -Infinity);
    const target = Math.min(best(grid), best(bayes));
    const gridEvals = evaluationsToReach(grid, target);
    const bayesEvals = evaluationsToReach(bayes, target);
    if (gridEvals === null || bayesEvals === null) return '';
    return (
        `Evals to reach the same score (${target.toFixed(4)}): grid ${gridEvals}, TPE ${bayesEvals}\n` +
        'One run only: both methods start from random points, so this varies between runs.'
    );
}

export type ParetoPreference = 'return' | 'drawdown' | 'winrate' | 'pf' | 'balanced';

export const PARETO_PREFERENCES: Record<ParetoPreference, string> = {
    return: 'Return tertinggi',
    drawdown: 'Drawdown terendah',
    winrate: 'Win rate tertinggi',
    pf: 'Profit factor tertinggi',
    balanced: 'Seimbang',
};

/** F5-11: the frontier point that fits one preference. "balanced" is closest to the best value of all four objectives. */
export function pickParetoPoint(frontier: ParetoPoint[], preference: ParetoPreference): ParetoPoint | null {
    if (!frontier.length) return null;
    // Without a single loss the profit factor is Infinity, which cannot be scaled: cap it at 10.
    const objectives = (p: ParetoPoint) => ({
        return: p.objectives.returnPct,
        drawdown: -p.objectives.drawdownPct,
        winrate: p.objectives.winRate,
        pf: Math.min(p.objectives.profitFactor, 10),
    });
    const keys = ['return', 'drawdown', 'winrate', 'pf'] as const;
    const rows = frontier.map(objectives);
    const low = keys.map((k) => Math.min(...rows.map((r) => r[k])));
    const high = keys.map((k) => Math.max(...rows.map((r) => r[k])));
    const share = (row: (typeof rows)[number]) =>
        keys.map((k, i) => (high[i] === low[i] ? 1 : (row[k] - low[i]) / (high[i] - low[i])));
    const total = (row: (typeof rows)[number]) => share(row).reduce((sum, v) => sum + v, 0);
    const value = (row: (typeof rows)[number]) =>
        preference === 'balanced' ? -Math.hypot(...share(row).map((v) => 1 - v)) : row[preference];

    let best = 0;
    for (let i = 1; i < rows.length; i++) {
        const diff = value(rows[i]) - value(rows[best]);
        // On a tie the point that is better overall wins.
        if (diff > 0 || (diff === 0 && total(rows[i]) > total(rows[best]))) best = i;
    }
    return frontier[best];
}

/** F5-11: reply after the user picked a preference. */
export function formatParetoChoice(point: ParetoPoint, preference: ParetoPreference, symbol: string): string {
    const o = point.objectives;
    const params = Object.entries(point.params).map(([k, v]) => `${k}: ${v}`).join('\n');
    const few = point.totalTrades !== undefined && point.totalTrades < 30;
    return clip(
        `🎚 ${PARETO_PREFERENCES[preference]} (${symbol})\n\n${params}\n\n` +
            `Return: ${o.returnPct.toFixed(2)}%\nMax drawdown: ${o.drawdownPct.toFixed(2)}%\n` +
            `Win rate: ${o.winRate.toFixed(1)}%\nProfit factor: ${formatProfitFactor(o.profitFactor)}\n` +
            `Jumlah trade: ${point.totalTrades ?? '-'}\n\n` +
            (few ? '⚠️ Kurang dari 30 trade: angka ini bisa jadi kebetulan.\n' : '') +
            'Ini hasil backtest untuk perbandingan. Strategi live tidak berubah.'
    );
}

/** F5-3: copy of the WFO tag, for callers that need it outside the optimizer. */
export function wfoWindowTag(windowNumber: number): string {
    return `wfo_window_${windowNumber}`;
}

/** Monte Carlo input: per-trade profit. Intra-trade drawdown is not tracked, so it is 0. */
export function tradesForMonteCarlo(trades: Trade[]): Array<{ profit: number; maxDrawdown: number }> {
    return trades.map((t) => ({ profit: t.profit ?? 0, maxDrawdown: 0 }));
}
