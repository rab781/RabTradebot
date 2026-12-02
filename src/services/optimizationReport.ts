/**
 * Text sections for the /optimize Telegram reply (Fase 5).
 * Pure functions: they take results and return strings, so they can be tested
 * without running a backtest.
 */
import { WFOResult, MonteCarloResult, ParetoResult } from './strategyOptimizer';
import { Trade } from '../types/strategy';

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

/** F5-11: the non-dominated set, ranked by return. */
export function formatParetoSection(pareto: ParetoResult, top: number = 3): string {
    const ranked = [...pareto.frontier].sort((a, b) => b.objectives.returnPct - a.objectives.returnPct);
    const lines = ranked.slice(0, top).map((p, i) => {
        const o = p.objectives;
        return (
            `${i + 1}. return=${o.returnPct.toFixed(2)}% dd=${o.drawdownPct.toFixed(2)}% ` +
            `win=${o.winRate.toFixed(1)}% PF=${o.profitFactor.toFixed(2)}`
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

/** F5-3: copy of the WFO tag, for callers that need it outside the optimizer. */
export function wfoWindowTag(windowNumber: number): string {
    return `wfo_window_${windowNumber}`;
}

/** Monte Carlo input: per-trade profit. Intra-trade drawdown is not tracked, so it is 0. */
export function tradesForMonteCarlo(trades: Trade[]): Array<{ profit: number; maxDrawdown: number }> {
    return trades.map((t) => ({ profit: t.profit ?? 0, maxDrawdown: 0 }));
}
