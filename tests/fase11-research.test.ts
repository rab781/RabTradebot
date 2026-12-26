import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkGate } from '../src/research/gate';
import { Candle, toDaily } from '../src/research/history';
import { donchianEnsemble, forecastTest, liveStrategyEquity, trailingVolatility } from '../src/research/pilot';
import { equalWeight, runWeights } from '../src/research/portfolio';
import {
    deflatedSharpe, matchVolatility, neweyWestT, normalCdf, normalQuantile, performance, seededRandom, sharpeDifferenceInterval, std,
} from '../src/research/stats';
import { readTrials, recordTrials } from '../src/research/trialLog';
import { assertCausal, leastSquares, outOfSampleR2, rollingForecast, trailingMean } from '../src/research/walkForward';
import { TrendBreakoutStrategy } from '../src/strategies/TrendBreakoutStrategy';

const HOUR = 3_600_000;

function noise(n: number, seed: number, drift = 0, scale = 0.02): number[] {
    const random = seededRandom(seed);
    return Array.from({ length: n }, () => drift + scale * normalQuantile(Math.min(Math.max(random(), 1e-6), 1 - 1e-6)));
}
const prices = (returns: number[]): number[] => {
    let p = 100;
    return returns.map((r) => (p *= 1 + r));
};
function hourly(returns: number[]): Candle[] {
    let close = 100;
    return returns.map((r, i) => {
        const open = close;
        close *= 1 + r;
        return [i * HOUR, open, Math.max(open, close) * 1.001, Math.min(open, close) * 0.999, close];
    });
}

describe('statistics', () => {
    it('measures return, Sharpe and drawdown', () => {
        const p = performance([0.1, -0.5, 0.2]);
        expect(p.maxDrawdown).toBeCloseTo(-0.5);
        expect(p.cagr).toBeCloseTo((1.1 * 0.5 * 1.2) ** (365 / 3) - 1);
        expect(performance([0, 0]).sharpe).toBe(0);
    });

    it('shows a smaller fixed position as equal skill', () => {
        const big = noise(500, 1, 0.001, 0.04);
        const small = matchVolatility(big, noise(500, 2, 0, 0.01));
        expect(std(small)).toBeCloseTo(std(noise(500, 2, 0, 0.01)));
        expect(performance(small).sharpe).toBeCloseTo(performance(big).sharpe);
        expect(performance(small).maxDrawdown).toBeGreaterThan(performance(big).maxDrawdown);
    });

    it('matches known normal values', () => {
        expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
        expect(normalCdf(-1.96)).toBeCloseTo(0.025, 4);
        expect(normalQuantile(0.95)).toBeCloseTo(1.6449, 3);
    });

    it('reduces to mean / standard error without lags', () => {
        const x = noise(200, 3, 0.01);
        expect(neweyWestT(x, 0)).toBeCloseTo((x.reduce((a, b) => a + b, 0) / 200 / std(x)) * Math.sqrt(200));
    });

    it('gives a repeatable interval that holds the true difference about 95% of the time', () => {
        const pairs = 100;
        let covered = 0;
        for (let i = 0; i < pairs; i++) {
            const [low, high] = sharpeDifferenceInterval(noise(300, 1000 + 2 * i), noise(300, 1001 + 2 * i), { samples: 200 });
            if (low <= 0 && high >= 0) covered++;
        }
        expect(covered).toBeGreaterThanOrEqual(88);
        expect(covered).toBeLessThan(pairs);
        const [a, b] = [noise(300, 1), noise(300, 2)];
        expect(sharpeDifferenceInterval(a, b)).toEqual(sharpeDifferenceInterval(a, b));
        expect(() => sharpeDifferenceInterval(a, b.slice(1))).toThrow('same days');
    });

    it('trusts a Sharpe less after more trials', () => {
        const returns = noise(600, 6, 0.0025);
        const [one, ten, hundred] = [1, 10, 100].map((trials) => deflatedSharpe(returns, trials));
        expect(one).toBeGreaterThan(ten);
        expect(ten).toBeGreaterThan(hundred);
        expect(deflatedSharpe(noise(600, 6, 0), 1)).toBeLessThan(0.95);
    });

    it('rejects the best of 100 strategies without skill', () => {
        const all = Array.from({ length: 100 }, (_, i) => noise(500, 100 + i));
        const best = all.reduce((a, b) => (performance(b).sharpe > performance(a).sharpe ? b : a));
        expect(deflatedSharpe(best, 1)).toBeGreaterThan(0.95);
        expect(deflatedSharpe(best, 100)).toBeLessThan(0.95);
    });
});

describe('walk-forward', () => {
    it('recovers a linear rule', () => {
        const x = noise(50, 7, 0, 1);
        const beta = leastSquares(x.map((v) => [1, v]), x.map((v) => 2 + 3 * v));
        expect(beta[0]).toBeCloseTo(2);
        expect(beta[1]).toBeCloseTo(3);
        expect(() => leastSquares([[1, 1], [2, 2]], [1, 2])).toThrow('collinear');
    });

    it('never uses an outcome that is not known yet', () => {
        const y = noise(120, 8);
        const run = (data: number[]) => rollingForecast(data.map((v) => [1, v]), data, 40);
        const changed = [...y];
        changed[100] = 5;
        const before = run(y);
        const after = run(changed);
        before.forEach((f, i) => {
            if (f.index < 100) expect(after[i].forecast).toBe(f.forecast);
        });
        expect(after.find((f) => f.index === 100)!.forecast).not.toBe(before.find((f) => f.index === 100)!.forecast);
    });

    it('scores a perfect forecast 1 and the benchmark itself 0', () => {
        expect(outOfSampleR2([1, 2, 4], [1, 2, 4], [2, 2, 2])).toBe(1);
        expect(outOfSampleR2([1, 2, 4], [2, 2, 2], [2, 2, 2])).toBe(0);
        expect(trailingMean([1, 2, 3, 4], 2)).toEqual([1, 1.5, 2.5, 3.5]);
    });

    it('catches a signal that looks ahead, and passes ours', () => {
        const closes = prices(noise(420, 9));
        expect(() => assertCausal((c) => c.map((_, i) => c[i + 1] ?? 0), closes)).toThrow('changes when data');
        expect(() => assertCausal(donchianEnsemble, closes)).not.toThrow();
        expect(() => assertCausal((c) => trailingVolatility(c).map((v) => v || 0), closes)).not.toThrow();
    });
});

describe('portfolio returns', () => {
    it('earns the move after the decision and pays for each trade', () => {
        const { returns, turnover } = runWeights([100, 110, 121, 121], [1, 0, 0, 0], 0.01);
        expect(returns[0]).toBe(0);
        expect(returns[1]).toBeCloseTo(0.1 - 0.01);
        expect(returns[2]).toBeCloseTo(-0.01 * (1.1 / 1.09));
        expect(returns[3]).toBe(0);
        expect(turnover).toBeCloseTo(1 + 1.1 / 1.09);
    });

    it('skips small changes but always closes', () => {
        const flat = [100, 100, 100, 100];
        expect(runWeights(flat, [0.5, 0.55, 0.55, 0], 0).turnover).toBeCloseTo(0.5);
        expect(runWeights(flat, [0.5, 0.7, 0, 0], 0).turnover).toBeCloseTo(1.4);
        expect(() => runWeights([1, 1], [1.5, 0])).toThrow('0 to 1');
    });

    it('averages only the coins that traded that day', () => {
        expect(equalWeight([new Map([[1, 0.1], [2, 0.2]]), new Map([[2, 0.4]])], 1, 4)).toEqual([0.1, expect.closeTo(0.3)]);
    });

    it('uses weights of exactly 0 to 1 for the ensemble', () => {
        const rising = donchianEnsemble(Array.from({ length: 400 }, (_, i) => 100 + i));
        expect(rising[399]).toBe(1);
        expect(donchianEnsemble(Array.from({ length: 400 }, (_, i) => 1000 - i))[399]).toBe(0);
    });

    it('trades the same days as the live strategy class', () => {
        const candles = hourly(noise(24 * 200, 10, 0.0002, 0.006));
        const bars = Array.from({ length: candles.length / 4 }, (_, i) => candles.slice(i * 4, i * 4 + 4));
        const frame: any = {
            open: bars.map((b) => b[0][1]), high: bars.map((b) => Math.max(...b.map((c) => c[2]))),
            low: bars.map((b) => Math.min(...b.map((c) => c[3]))), close: bars.map((b) => b[3][4]),
        };
        const strategy = new TrendBreakoutStrategy();
        const meta: any = {};
        strategy.populateExitTrend(strategy.populateEntryTrend(strategy.populateIndicators(frame, meta), meta), meta);
        let entry = 0;
        let value = 1;
        let trades = 0;
        for (let t = 201; t < bars.length; t++) {
            if (entry) {
                if (frame.low[t] <= entry * 0.9) { value *= (entry * 0.9) / entry; entry = 0; }
                else if (frame.exit_long[t]) { value *= frame.close[t] / entry; entry = 0; }
            } else if (frame.enter_long[t]) { entry = frame.close[t]; trades++; }
        }
        if (entry) value *= frame.close[bars.length - 1] / entry;
        const equity = [...liveStrategyEquity(candles, 0).values()];
        expect(trades).toBeGreaterThan(3);
        expect(equity[equity.length - 1]).toBeCloseTo(value);
    });
});

describe('forecast test', () => {
    it('finds clustered volatility but no direction in random returns', () => {
        const calm = noise(24 * 1100, 11, 0, 1);
        const candles = hourly(calm.map((z, i) => z * (Math.floor(i / (24 * 45)) % 2 ? 0.01 : 0.003)));
        const result = forecastTest(toDaily(candles));
        expect(result.volatilityR2).toBeGreaterThan(0.2);
        expect(result.volatilityT).toBeGreaterThan(2);
        expect(result.returnR2).toBeLessThan(0.02);
    });

    it('leaves out days with too few hours', () => {
        const candles = hourly(noise(48, 12)).filter((_, i) => i < 24 || i > 40);
        expect(toDaily(candles).map((d) => d.day)).toEqual([0]);
    });
});

describe('pass rules', () => {
    const good = noise(700, 13, 0.004);
    const input = { candidate: good, baselines: { market: noise(700, 14, 0) }, cost: 0.0015, trials: 5, includesDelisted: true };

    it('passes only when every rule holds', () => {
        expect(checkGate(input).passed).toBe(true);
        expect(checkGate({ ...input, cost: 0.001 }).passed).toBe(false);
        expect(checkGate({ ...input, includesDelisted: false }).passed).toBe(false);
        expect(checkGate({ ...input, baselines: { better: good.map((r) => r + 0.001) } }).passed).toBe(false);
        expect(checkGate({ ...input, candidate: noise(700, 15, 0.0005), trials: 100 }).passed).toBe(false);
        expect(() => checkGate({ ...input, baselines: {} })).toThrow('baseline');
    });
});

describe('trial log', () => {
    it('keeps every trial once', () => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trials-')), 'sub', 'trials.jsonl');
        const trial = { family: 'trend', name: 'a', config: { x: 1, y: 2 }, period: 'p', dailySharpe: 0.1, days: 10 };
        expect(readTrials(file)).toEqual([]);
        expect(recordTrials([trial, trial], file)).toHaveLength(1);
        expect(recordTrials([{ ...trial, config: { y: 2, x: 1 } }], file)).toHaveLength(0);
        expect(recordTrials([{ ...trial, config: { x: 2, y: 2 } }], file)).toHaveLength(1);
        expect(readTrials(file)).toHaveLength(2);
        fs.rmSync(path.dirname(path.dirname(file)), { recursive: true });
    });
});
