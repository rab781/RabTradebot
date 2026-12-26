/**
 * Repeats the first Fase 11 tests from RISET_PREDIKSI.md: npm run research:pilot
 * 1. Can tomorrow's volatility and return be forecast? 2. How did the trend strategies do after the
 * paper's data ended? The rules come from the papers; nothing is tuned here.
 */
import { emaSeries, priorMax, priorMin, TREND_BREAKOUT_DEFAULTS } from '../strategies/TrendBreakoutStrategy';
import { checkGate } from './gate';
import { Candle, DailyBar, DAY_MS, hourlyHistory, toDaily } from './history';
import { equalWeight, RESEARCH_COST, runWeights } from './portfolio';
import { DAYS_PER_YEAR, dailySharpe, matchVolatility, neweyWestT, performance, std } from './stats';
import { recordTrials } from './trialLog';
import { outOfSampleR2, rollingForecast, trailingMean } from './walkForward';

export const COINS = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT', 'SOLUSDT'];
const FROM = Date.UTC(2018, 0, 1);
const TO = Date.UTC(2026, 11, 26);
const TRAINING_DAYS = 730;
const LOOKBACKS = [5, 10, 20, 30, 60, 90, 150, 250, 360];
const TARGET_VOLATILITY = 0.25;
/** The rules of the live strategy were picked from about 75 (see TrendBreakoutStrategy). */
const EARLIER_TREND_TRIALS = 75;

const dayNumber = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const simpleReturns = (closes: number[]): number[] => closes.map((c, i) => (i ? c / closes[i - 1] - 1 : 0));

export interface ForecastTest {
    days: number;
    /** Volatility: error reduction against the mean of the last 30 days, and its t-statistic. */
    volatilityR2: number;
    volatilityT: number;
    returnR2: number;
    directionHit: number;
    directionBaseline: number;
}

/** HAR (Corsi, 2009): tomorrow's log variance from the last day, week and month. */
export function harFeatures(logVariance: number[]): number[][] {
    const week = trailingMean(logVariance, 7);
    const month = trailingMean(logVariance, 30);
    return logVariance.map((v, i) => [1, v, week[i], month[i]]);
}

export function forecastTest(bars: DailyBar[], fromDay = 0): ForecastTest {
    const logVariance = bars.map((b) => Math.log(b.realizedVariance + 1e-10));
    const returns = bars.map((b, i) => (i ? Math.log(b.close / bars[i - 1].close) : 0));
    const month = trailingMean(logVariance, 30);
    const weekVariance = trailingMean(logVariance, 7);
    const weekReturn = trailingMean(returns, 7);
    const monthReturn = trailingMean(returns, 30);
    const start = TRAINING_DAYS + 30;
    const inPeriod = (f: { index: number }) => bars[f.index + 1].day >= fromDay;

    const volatility = rollingForecast(harFeatures(logVariance), logVariance, TRAINING_DAYS, start).filter(inPeriod);
    const direction = rollingForecast(
        returns.map((r, i) => [1, r, weekReturn[i], monthReturn[i], weekVariance[i]]), returns, TRAINING_DAYS, start,
    ).filter(inPeriod);

    const up = direction.filter((f) => f.actual > 0).length / direction.length;
    return {
        days: volatility.length,
        volatilityR2: outOfSampleR2(volatility.map((f) => f.actual), volatility.map((f) => f.forecast), volatility.map((f) => month[f.index])),
        volatilityT: neweyWestT(volatility.map((f) => (f.actual - month[f.index]) ** 2 - (f.actual - f.forecast) ** 2)),
        returnR2: outOfSampleR2(direction.map((f) => f.actual), direction.map((f) => f.forecast), direction.map((f) => f.historicalMean)),
        directionHit: direction.filter((f) => Math.sign(f.actual) === Math.sign(f.forecast)).length / direction.length,
        directionBaseline: Math.max(up, 1 - up),
    };
}

/** Annual volatility of the last 90 daily returns; NaN before that. */
export function trailingVolatility(closes: number[]): number[] {
    const returns = simpleReturns(closes);
    return closes.map((_, t) => (t < 90 ? Number.NaN : std(returns.slice(t - 89, t + 1)) * Math.sqrt(DAYS_PER_YEAR)));
}

const volatilityScale = (volatility: number): number =>
    Number.isFinite(volatility) && volatility > 0 ? Math.min(TARGET_VOLATILITY / volatility, 1) : 0;

/** Share of nine Donchian models that are long (Zarattini, Pagani & Barbon, 2025). */
export function donchianEnsemble(closes: number[]): number[] {
    const longs = new Array<number>(closes.length).fill(0);
    for (const lookback of LOOKBACKS) {
        let long = false;
        let stop = 0;
        for (let t = lookback - 1; t < closes.length; t++) {
            const window = closes.slice(t - lookback + 1, t + 1);
            const high = Math.max(...window);
            const middle = (high + Math.min(...window)) / 2;
            if (long) {
                if (closes[t] <= stop) long = false;
                else stop = Math.max(stop, middle);
            } else if (closes[t] >= high) {
                long = true;
                stop = middle;
            }
            if (long) longs[t]++;
        }
    }
    return longs.map((n) => n / LOOKBACKS.length);
}

/** Equity at the end of each UTC day of the live 4h rules, fully invested while in a trade. */
export function liveStrategyEquity(candles: Candle[], cost = RESEARCH_COST): Map<number, number> {
    const bars: { slot: number; high: number; low: number; close: number }[] = [];
    for (const [time, , high, low, close] of candles) {
        const slot = Math.floor(time / (4 * 3_600_000));
        const last = bars[bars.length - 1];
        if (last?.slot === slot) {
            last.high = Math.max(last.high, high);
            last.low = Math.min(last.low, low);
            last.close = close;
        } else bars.push({ slot, high, low, close });
    }
    const { entryChannel, exitChannel, trendEma } = TREND_BREAKOUT_DEFAULTS;
    const close = bars.map((b) => b.close);
    const ema = emaSeries(close, trendEma);
    const channelHigh = priorMax(bars.map((b) => b.high), entryChannel);
    const channelLow = priorMin(bars.map((b) => b.low), exitChannel);
    const equity = new Map<number, number>();
    let value = 1;
    let entry: number | null = null;
    bars.forEach((bar, t) => {
        if (t > trendEma) {
            if (entry !== null) {
                const stop = entry * 0.9;
                if (bar.low <= stop) {
                    value *= (stop / close[t - 1]) * (1 - cost);
                    entry = null;
                } else {
                    value *= close[t] / close[t - 1];
                    if (close[t] < channelLow[t]) {
                        value *= 1 - cost;
                        entry = null;
                    }
                }
            } else if (close[t] > channelHigh[t] && close[t] > ema[t]) {
                entry = close[t];
                value *= 1 - cost;
            }
        }
        equity.set(Math.floor(bar.slot / 6), value);
    });
    return equity;
}

export const STRATEGIES = ['buy and hold', 'live 4h', 'live 4h + volatility target', 'Donchian ensemble', 'Donchian ensemble + volatility target'] as const;
export type StrategyName = (typeof STRATEGIES)[number];

/** Daily returns of each strategy for one coin, by day number. */
export function strategyReturns(candles: Candle[], bars: DailyBar[]): Record<StrategyName, Map<number, number>> {
    const closes = bars.map((b) => b.close);
    const scale = trailingVolatility(closes).map(volatilityScale);
    const ensemble = donchianEnsemble(closes);
    const equity = liveStrategyEquity(candles);
    const live = simpleReturns(bars.map((b) => equity.get(b.day) ?? Number.NaN));
    const byDay = (returns: number[]) =>
        new Map(bars.map((b, i): [number, number] => [b.day, returns[i]]).slice(Math.max(...LOOKBACKS)));
    return {
        'buy and hold': byDay(simpleReturns(closes)),
        'live 4h': byDay(live),
        // Resizing an open trade is taken as free here; F11-4 measures it with real orders.
        'live 4h + volatility target': byDay(live.map((r, i) => (i ? r * scale[i - 1] : 0))),
        'Donchian ensemble': byDay(runWeights(closes, ensemble).returns),
        'Donchian ensemble + volatility target': byDay(runWeights(closes, ensemble.map((w, i) => w * scale[i])).returns),
    };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

async function main(): Promise<void> {
    const histories = await Promise.all(COINS.map((coin) => hourlyHistory(coin, FROM, TO)));
    const daily = histories.map(toDaily);

    console.log('\n1. One-day-ahead forecasts, trained on the 730 days before each day');
    for (const [label, from] of [['2020-2026', 0], ['2025-2026', dayNumber('2025-01-01')]] as const) {
        console.log(`\n${label}`);
        console.table(Object.fromEntries(COINS.map((coin, i) => {
            const r = forecastTest(daily[i], from);
            return [coin, {
                days: r.days, 'volatility error cut': pct(r.volatilityR2), t: r.volatilityT.toFixed(1),
                'return R2': r.returnR2.toFixed(4), 'direction right': pct(r.directionHit), 'fixed guess right': pct(r.directionBaseline),
            }];
        })));
    }

    const perCoin = histories.map((candles, i) => strategyReturns(candles, daily[i]));
    const portfolio = (name: StrategyName, from: string, to: string) =>
        equalWeight(perCoin.map((c) => c[name]), dayNumber(from), dayNumber(to));
    console.log('\n2. Equal-weight portfolio of the six coins, 0.15% per trade');
    for (const [label, from, to] of [['2019-2024', '2019-01-01', '2025-01-01'], ['After the paper: 2025-04 to 2026-12', '2025-04-01', '2026-12-26']]) {
        console.log(`\n${label}`);
        console.table(Object.fromEntries(STRATEGIES.map((name) => {
            const p = performance(portfolio(name, from, to));
            return [name, { 'per year': pct(p.cagr), volatility: pct(p.volatility), Sharpe: p.sharpe.toFixed(2), 'max drawdown': pct(p.maxDrawdown) }];
        })));
    }

    const period: [string, string] = ['2025-04-01', '2026-12-26'];
    const live = portfolio('live 4h', ...period);
    const tested = STRATEGIES.filter((name) => name !== 'buy and hold');
    recordTrials(tested.map((name) => {
        const returns = portfolio(name, ...period);
        return {
            family: 'trend', name, period: period.join('..'), days: returns.length, dailySharpe: dailySharpe(returns),
            config: { coins: COINS.length, cost: RESEARCH_COST, targetVolatility: name.includes('target') ? TARGET_VOLATILITY : null },
        };
    }));
    const fixed = performance(matchVolatility(live, portfolio('live 4h + volatility target', ...period)));
    console.log(`\nLive 4h at a smaller fixed size with the same volatility: ${pct(fixed.cagr)} per year, max drawdown ${pct(fixed.maxDrawdown)}`);

    console.log('\n3. Fase 11.0 pass rules on the period after the paper');
    for (const name of ['live 4h + volatility target', 'Donchian ensemble + volatility target'] as const) {
        const result = checkGate({
            candidate: portfolio(name, ...period),
            baselines: { 'buy and hold': portfolio('buy and hold', ...period), 'live 4h': live },
            cost: RESEARCH_COST,
            trials: EARLIER_TREND_TRIALS + tested.length,
            includesDelisted: false,
        });
        console.log(`\n${result.passed ? 'PASS' : 'FAIL'}  ${name}`);
        for (const c of result.checks) console.log(`  ${c.passed ? 'ok  ' : 'fail'}  ${c.rule}: ${c.detail}`);
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
