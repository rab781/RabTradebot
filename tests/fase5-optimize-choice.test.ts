import { evaluationsToReach, formatParetoChoice, formatParetoSection, formatSameScoreLine, pickParetoPoint } from '../src/services/optimizationReport';
import { ParetoPoint, StrategyOptimizer } from '../src/services/strategyOptimizer';
import { BayesianOptimizer } from '../src/services/bayesianOptimizer';
import { StrategyOptimizationResult } from '../src/types/strategy';

const run = (scores: number[]): StrategyOptimizationResult[] =>
    scores.map((score, i) => ({ params: {}, score, evaluation: i + 1, backtestResult: {} as any })).sort((a, b) => b.score - a.score);

const point = (returnPct: number, drawdownPct: number, winRate: number, profitFactor: number, totalTrades = 50): ParetoPoint => ({
    params: { id: returnPct }, objectives: { returnPct, drawdownPct, winRate, profitFactor }, isDominated: false, totalTrades,
});

describe('F5-8 evaluations to the same score', () => {
    it('finds the first evaluation that reached the target, whatever the order of the results', () => {
        expect(evaluationsToReach(run([1, 5, 3, 7]), 4)).toBe(2);
        expect(evaluationsToReach(run([1, 2]), 9)).toBeNull();
    });

    it('compares at the best score both methods reached', () => {
        expect(formatSameScoreLine(run([1, 2, 6]), run([6.5, 1, 9]))).toContain('(6.0000): grid 3, TPE 1');
        expect(formatSameScoreLine(run([-3, -1]), run([-5, -2]))).toContain('(-2.0000): grid 2, TPE 2');
        expect(formatSameScoreLine([], run([1]))).toBe('');
    });
});

describe('F5-11 frontier list', () => {
    it('shows the same outcome once', () => {
        const frontier = [point(3, 1, 50, 2), point(3, 1, 50, 2), point(2, 0.5, 50, 2)];
        const text = formatParetoSection({ frontier, allPoints: frontier, frontierSize: 3, summary: '' });
        expect(text.match(/return=3\.00%/g)).toHaveLength(1);
        expect(text).toContain('2. return=2.00%');
    });
});

describe('F5-11 choosing a frontier point', () => {
    const risky = point(30, 20, 40, 1.5);
    const safe = point(5, 2, 55, 1.4);
    const middle = point(22, 6, 52, 1.9);
    const frontier = [risky, safe, middle];

    it('picks by preference', () => {
        expect(pickParetoPoint(frontier, 'return')).toBe(risky);
        expect(pickParetoPoint(frontier, 'drawdown')).toBe(safe);
        expect(pickParetoPoint(frontier, 'winrate')).toBe(safe);
        expect(pickParetoPoint(frontier, 'pf')).toBe(middle);
        expect(pickParetoPoint(frontier, 'balanced')).toBe(middle);
        expect(pickParetoPoint([], 'balanced')).toBeNull();
    });

    it('copes with an infinite profit factor', () => {
        const lucky = point(1, 1, 100, Infinity, 2);
        expect(pickParetoPoint([risky, lucky], 'pf')).toBe(lucky);
        expect(pickParetoPoint([risky, lucky], 'balanced')).not.toBeNull();
        const text = formatParetoChoice(lucky, 'pf', 'BTCUSDT');
        expect(text).toContain('no losses');
        expect(text).toContain('Kurang dari 30 trade');
        expect(formatParetoChoice(risky, 'return', 'BTCUSDT')).not.toContain('Kurang dari');
    });

    it('keeps a point that is only better on profit factor', () => {
        const row = (profitFactor: number) => ({
            params: {}, score: 1, backtestResult: { totalProfitPct: 5, maxDrawdownPct: 5, winRate: 50, profitFactor } as any,
        });
        const optimizer = new StrategyOptimizer({} as any, [], {} as any, {});
        const result = optimizer.computeParetoFrontier([row(1.2), row(1.8)]);
        expect(result.frontier.map((p) => p.objectives.profitFactor)).toEqual([1.8]);
    });
});

describe('optimizers leave room for the live session', () => {
    const zeros = (f: any) => f.close.map(() => 0);
    const strategy = {
        name: 'S', maxOpenTrades: 1, stakeAmount: 100, startupCandleCount: 0, stoploss: -0.1, buyRsi: 30,
        populateIndicators: (f: any) => f,
        populateEntryTrend: (f: any) => ({ ...f, enter_long: zeros(f), enter_short: zeros(f), enter_tag: zeros(f) }),
        populateExitTrend: (f: any) => ({ ...f, exit_long: zeros(f), exit_short: zeros(f), exit_tag: zeros(f) }),
    } as any;
    const data = Array.from({ length: 60 }, (_, i) => ({
        timestamp: i * 3_600_000, date: new Date(i * 3_600_000), open: 100, high: 101, low: 99, close: 100, volume: 1,
    })) as any;
    const config = { maxEvals: 4, timerange: 't', timeframe: '1h', metric: 'total_profit' as const };
    const space = { buyRsi: { type: 'int' as const, low: 20, high: 30, step: 2 } };

    it.each([
        ['grid', () => new StrategyOptimizer(strategy, data, config, space).optimize()],
        ['TPE', () => new BayesianOptimizer(strategy, data, config, space).optimize()],
    ])('%s lets other work run between backtests and numbers its evaluations', async (_name, optimize) => {
        let turns = 0;
        let running = true;
        const tick = () => { turns++; if (running) setImmediate(tick); };
        setImmediate(tick);
        const results = await optimize();
        running = false;
        expect(turns).toBeGreaterThanOrEqual(3);
        expect(results.map((r) => r.evaluation).sort()).toEqual([1, 2, 3, 4]);
    });
});
