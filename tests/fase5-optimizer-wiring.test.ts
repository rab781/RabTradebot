import {
    formatWfoSection,
    formatMonteCarloSection,
    formatParetoSection,
    formatEfficiencySection,
    tradesForMonteCarlo,
    wfoWindowTag,
    MAX_SECTION_CHARS,
} from '../src/services/optimizationReport';
import { StrategyOptimizer, WFOResult, MonteCarloResult, ParetoResult } from '../src/services/strategyOptimizer';
import { IStrategy, Trade } from '../src/types/strategy';
import { OHLCVCandle } from '../src/types/dataframe';

const emptyDist = { p5: 0, p25: 0, median: 0, p75: 0, p95: 0 };

function backtest(overrides: Record<string, any> = {}): any {
    return {
        trades: [],
        totalProfitPct: 1,
        maxDrawdownPct: 2,
        winRate: 50,
        profitFactor: 1.5,
        sharpeRatio: 1,
        ...overrides,
    };
}

describe('F5-3 / F5-4 walk-forward section', () => {
    const wfo: WFOResult = {
        windows: [
            { window: 1, inSampleScore: 2, outOfSampleScore: 1.5, stabilityRatio: 0.75, bestParams: { buyRsi: 30 }, backtestResult: backtest({ tags: ['wfo_window_1'] }) },
            { window: 2, inSampleScore: 2, outOfSampleScore: 1, stabilityRatio: 0.5, bestParams: { buyRsi: 35 }, backtestResult: backtest() },
        ],
        bestStableParams: { buyRsi: 30 },
        avgStabilityRatio: 0.625,
        summary: '',
    };

    test('lists each window with its tag and stability ratio', () => {
        const text = formatWfoSection(wfo);
        expect(text).toContain('W1 [wfo_window_1]');
        expect(text).toContain('W2 [wfo_window_2]');
        expect(text).toContain('ratio=0.75');
    });

    test('shows the average stability and the stable parameters', () => {
        const text = formatWfoSection(wfo);
        expect(text).toContain('Avg stability (OOS/IS): 0.63');
        expect(text).toContain('Stable params: buyRsi: 30');
    });

    test('window tag helper matches the tag written by walkForwardOptimize', () => {
        expect(wfoWindowTag(3)).toBe('wfo_window_3');
    });
});

describe('F5-10 Monte Carlo section', () => {
    const mc: MonteCarloResult = {
        simulations: 1000,
        profitDistribution: { p5: -4, p25: 1, median: 3, p75: 5, p95: 8 },
        drawdownDistribution: { p5: 1, p25: 2, median: 3, p75: 4, p95: 9 },
        sharpeDistribution: emptyDist,
        summary: '',
    };

    test('states the 95% drawdown and the worst-5% profit in plain language', () => {
        const text = formatMonteCarloSection(mc, 40);
        expect(text).toContain('In 95% of scenarios, max drawdown < 9.0%.');
        expect(text).toContain('In the worst 5% of scenarios, profit = -4.00.');
    });

    test('reports when there are no trades', () => {
        expect(formatMonteCarloSection(mc, 0)).toContain('no trades');
    });
});

describe('F5-11 Pareto section', () => {
    const point = (returnPct: number, drawdownPct: number) => ({
        params: {},
        objectives: { returnPct, drawdownPct, winRate: 50, profitFactor: 1.2 },
        isDominated: false,
    });

    test('ranks frontier points by return and reports the frontier size', () => {
        const pareto: ParetoResult = {
            frontier: [point(3, 5), point(8, 12), point(5, 6)],
            allPoints: [point(3, 5), point(8, 12), point(5, 6), point(1, 20)],
            frontierSize: 3,
            summary: '',
        };
        const text = formatParetoSection(pareto, 2);
        expect(text).toContain('3 of 4 non-dominated');
        expect(text.indexOf('return=8.00%')).toBeLessThan(text.indexOf('return=5.00%'));
        expect(text).not.toContain('return=3.00%');
    });

    test('handles an empty frontier', () => {
        const text = formatParetoSection({ frontier: [], allPoints: [], frontierSize: 0, summary: '' });
        expect(text).toContain('no frontier points');
    });
});

describe('F5-8 efficiency section', () => {
    test('shows evaluations and scores for both methods', () => {
        const text = formatEfficiencySection(2, 50, 2.5, 50);
        expect(text).toContain('Grid: 50 evals, best score 2.0000');
        expect(text).toContain('TPE: 50 evals, best score 2.5000 (+25.0%)');
    });
});

describe('Monte Carlo input', () => {
    test('maps trade profit and sets intra-trade drawdown to 0', () => {
        const trades = [{ profit: 5 }, {}] as unknown as Trade[];
        expect(tradesForMonteCarlo(trades)).toEqual([
            { profit: 5, maxDrawdown: 0 },
            { profit: 0, maxDrawdown: 0 },
        ]);
    });
});

describe('Telegram section limit', () => {
    test('long sections are clipped to the section limit', () => {
        const longWindows = Array.from({ length: 200 }, (_, i) => ({
            window: i + 1,
            inSampleScore: 1,
            outOfSampleScore: 1,
            stabilityRatio: 1,
            bestParams: {},
            backtestResult: backtest(),
        }));
        const text = formatWfoSection({ windows: longWindows, bestStableParams: {}, avgStabilityRatio: 1, summary: '' });
        expect(text.length).toBeLessThanOrEqual(MAX_SECTION_CHARS);
    });
});

describe('F5-3 tag on walk-forward results', () => {
    test('each out-of-sample BacktestResult carries its wfo_window_N tag', async () => {
        const strategy = {
            name: 'TagStrategy',
            maxOpenTrades: 3,
            stakeAmount: 100,
            populateIndicators: jest.fn(),
            populateEntryTrend: jest.fn(),
            populateExitTrend: jest.fn(),
            buyRsi: 30,
            sellRsi: 70,
        } as unknown as IStrategy;

        const data: OHLCVCandle[] = [];
        let price = 100;
        for (let i = 0; i < 300; i++) {
            const close = price + Math.sin(i / 5) * 2;
            data.push({ date: new Date(1000 + i * 3600_000), open: price, high: Math.max(price, close) + 0.5, low: Math.min(price, close) - 0.5, close, volume: 1000 } as unknown as OHLCVCandle);
            price = close;
        }

        const optimizer = new StrategyOptimizer(
            strategy,
            data,
            { maxEvals: 2, timerange: 'test', timeframe: '1h', metric: 'sharpe_ratio', randomState: 1 },
            { buyRsi: { type: 'int', low: 20, high: 30, step: 5 } }
        );

        const result = await optimizer.walkForwardOptimize(2, 0.7);

        expect(result.windows.length).toBeGreaterThan(0);
        result.windows.forEach((w) => {
            expect(w.backtestResult.tags).toEqual([`wfo_window_${w.window}`]);
        });
    }, 120_000);
});
