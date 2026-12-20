/**
 * Trend breakout (Donchian) on 4h candles, long only.
 *
 * Entry: the candle closes above the highest high of the previous 20 candles
 * while above its 200-candle EMA (only buy breakouts inside an uptrend).
 * Exit: the candle closes below the lowest low of the previous 20 candles.
 * Stop loss 10% as a disaster stop; no take profit and no trailing stop, so a
 * trend is held until the exit channel breaks.
 *
 * Chosen from a sweep of ~75 rule sets on 2021-01..2024-06 across six pairs,
 * then checked once on 2024-07..2026-12 (data not used for the choice): profit
 * factor above 1 on five of six pairs while buy & hold lost on five of six.
 * The edge is modest and mostly comes from staying out of downtrends.
 */
import { DataFrame } from '../types/dataframe';
import { IStrategy, StrategyMetadata } from '../types/strategy';

export interface TrendBreakoutParams {
    entryChannel: number;
    exitChannel: number;
    trendEma: number;
}

export const TREND_BREAKOUT_DEFAULTS: TrendBreakoutParams = { entryChannel: 20, exitChannel: 20, trendEma: 200 };

/** EMA seeded with the simple mean of the first `period` values; NaN before that. */
export function emaSeries(values: number[], period: number): number[] {
    const out = new Array<number>(values.length).fill(Number.NaN);
    if (values.length < period) return out;
    const k = 2 / (period + 1);
    let prev = 0;
    for (let i = 0; i < period; i++) prev += values[i];
    prev /= period;
    out[period - 1] = prev;
    for (let i = period; i < values.length; i++) {
        prev = values[i] * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
}

/** Highest of `values` over the `period` entries before i (i itself excluded). */
export function priorMax(values: number[], period: number): number[] {
    const out = new Array<number>(values.length).fill(Number.NaN);
    for (let i = period; i < values.length; i++) {
        let max = -Infinity;
        for (let j = i - period; j < i; j++) if (values[j] > max) max = values[j];
        out[i] = max;
    }
    return out;
}

/** Lowest of `values` over the `period` entries before i (i itself excluded). */
export function priorMin(values: number[], period: number): number[] {
    const out = new Array<number>(values.length).fill(Number.NaN);
    for (let i = period; i < values.length; i++) {
        let min = Infinity;
        for (let j = i - period; j < i; j++) if (values[j] < min) min = values[j];
        out[i] = min;
    }
    return out;
}

export class TrendBreakoutStrategy implements IStrategy {
    name = 'TrendBreakoutStrategy';
    version = '1.0.0';
    timeframe = '4h';
    canShort = false;

    stoploss = -0.10;
    /** Empty: no take profit. Live trading reads this as "do not set a TP". */
    minimalRoi: { [key: string]: number } = {};
    trailingStop = false;

    stakeAmount: number | 'unlimited' = 'unlimited';
    maxOpenTrades = 1;

    startupCandleCount: number;
    processOnlyNewCandles = true;
    useExitSignal = true;
    exitProfitOnly = false;
    exitProfitOffset = 0;
    ignoreRoiIfEntrySignal = false;

    readonly params: TrendBreakoutParams;

    constructor(params: Partial<TrendBreakoutParams> = {}) {
        this.params = { ...TREND_BREAKOUT_DEFAULTS, ...params };
        this.startupCandleCount = Math.max(this.params.trendEma, this.params.entryChannel, this.params.exitChannel) + 10;
    }

    populateIndicators(dataframe: DataFrame, _metadata: StrategyMetadata): DataFrame {
        const close = dataframe.close as number[];
        dataframe.trend_ema = emaSeries(close, this.params.trendEma);
        dataframe.entry_high = priorMax(dataframe.high as number[], this.params.entryChannel);
        dataframe.exit_low = priorMin(dataframe.low as number[], this.params.exitChannel);
        return dataframe;
    }

    populateEntryTrend(dataframe: DataFrame, _metadata: StrategyMetadata): DataFrame {
        const close = dataframe.close as number[];
        const ema = dataframe.trend_ema as number[];
        const high = dataframe.entry_high as number[];
        const n = close.length;
        dataframe.enter_long = new Array(n).fill(0);
        dataframe.enter_short = new Array(n).fill(0);
        dataframe.enter_tag = new Array(n).fill('');
        for (let i = 0; i < n; i++) {
            if (Number.isFinite(ema[i]) && Number.isFinite(high[i]) && close[i] > high[i] && close[i] > ema[i]) {
                (dataframe.enter_long as number[])[i] = 1;
                (dataframe.enter_tag as string[])[i] = `breakout_${this.params.entryChannel}`;
            }
        }
        return dataframe;
    }

    populateExitTrend(dataframe: DataFrame, _metadata: StrategyMetadata): DataFrame {
        const close = dataframe.close as number[];
        const low = dataframe.exit_low as number[];
        const n = close.length;
        dataframe.exit_long = new Array(n).fill(0);
        dataframe.exit_short = new Array(n).fill(0);
        dataframe.exit_tag = new Array(n).fill('');
        for (let i = 0; i < n; i++) {
            if (Number.isFinite(low[i]) && close[i] < low[i]) {
                (dataframe.exit_long as number[])[i] = 1;
                (dataframe.exit_tag as string[])[i] = `channel_low_${this.params.exitChannel}`;
            }
        }
        return dataframe;
    }
}
