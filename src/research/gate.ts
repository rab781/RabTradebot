/** The pass rules of Fase 11.0. They were fixed before any result was seen; do not loosen them to fit one. */
import { RESEARCH_COST } from './portfolio';
import { dailySharpe, deflatedSharpe, matchVolatility, performance, sharpeDifferenceInterval } from './stats';

export const MIN_DEFLATED_SHARPE = 0.95;

export interface GateInput {
    /** Daily returns after costs, only on days not used to fit or choose the strategy. */
    candidate: number[];
    /** Simple guesses and the live strategy, over the same days. */
    baselines: Record<string, number[]>;
    cost: number;
    /** Everything tried in this family, including what was thrown away. */
    trials: number;
    trialSharpes?: number[];
    /** Rule 4: coins that were later removed from the exchange are part of the test. */
    includesDelisted: boolean;
}

export interface GateResult {
    passed: boolean;
    checks: { rule: string; passed: boolean; detail: string }[];
}

export function checkGate(input: GateInput): GateResult {
    const { candidate, baselines, cost, trials, trialSharpes } = input;
    if (!Object.keys(baselines).length) throw new Error('At least one baseline is needed');
    const own = performance(candidate);
    const checks: GateResult['checks'] = Object.entries(baselines).map(([name, returns]) => {
        // Sharpe does not change with position size; the drawdown is shown at equal volatility.
        const other = performance(matchVolatility(returns, candidate));
        const [low, high] = sharpeDifferenceInterval(candidate, returns);
        return {
            rule: `Sharpe above "${name}"`,
            passed: dailySharpe(candidate) > dailySharpe(returns),
            detail:
                `${own.sharpe.toFixed(2)} vs ${other.sharpe.toFixed(2)}, 95% interval of the difference ` +
                `${low.toFixed(2)} to ${high.toFixed(2)}; drawdown ${(own.maxDrawdown * 100).toFixed(1)}% vs ` +
                `${(other.maxDrawdown * 100).toFixed(1)}% at equal risk`,
        };
    });
    const dsr = deflatedSharpe(candidate, trials, trialSharpes);
    checks.push(
        {
            rule: `Deflated Sharpe above ${MIN_DEFLATED_SHARPE}`,
            passed: dsr > MIN_DEFLATED_SHARPE,
            detail: `${dsr.toFixed(3)} after ${trials} trials on ${candidate.length} days`,
        },
        {
            rule: `Cost of at least ${RESEARCH_COST * 100}%`,
            passed: cost >= RESEARCH_COST,
            detail: `${(cost * 100).toFixed(2)}% per trade`,
        },
        {
            rule: 'Delisted coins included',
            passed: input.includesDelisted,
            detail: input.includesDelisted ? 'yes' : 'no, results are likely too good',
        }
    );
    return { passed: checks.every((c) => c.passed), checks };
}
