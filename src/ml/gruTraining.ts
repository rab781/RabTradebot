import * as path from 'path';
import { FeatureEngineeringService, FeatureSet } from '../services/featureEngineering';
import { OHLCVCandle } from '../types/dataframe';
import { SimpleGRUModel } from './simpleGRUModel';

export const GRU_TIMEFRAME = '1h';
export const GRU_TIMEFRAME_MS = 3_600_000;
export const GRU_ROOT = './models/gru';

export interface GruMeta {
    symbol: string;
    timeframe: string;
    /** Also used as the model version of the predictions it makes. */
    trainedAt: string;
    from: number;
    to: number;
    samples: number;
    bestEpoch: number;
    /** Fraction correct on the newest 15% of the data, which training never saw. */
    testAccuracy: number;
    testSamples: number;
    /** Fraction correct when always giving the most common answer of that same period. */
    baselineAccuracy: number;
    /** [actual][predicted], both in UP, DOWN, NEUTRAL order. */
    confusionMatrix: number[][];
    walkForward?: { windows: number; meanAccuracy: number; worstAccuracy: number; bestAccuracy: number };
}

export function gruDir(symbol: string, root = GRU_ROOT): string {
    if (!/^[A-Z0-9]{2,20}$/.test(symbol)) throw new Error(`Invalid symbol: ${symbol}`);
    return path.join(root, symbol);
}

/** Features of every candle whose next candle is known, with that next candle's price change. */
export function buildTrainingSet(
    candles: OHLCVCandle[],
    symbol: string,
): { features: FeatureSet[]; targets: number[] } {
    const indexByTime = new Map(candles.map((candle, i) => [candle.timestamp, i]));
    const features: FeatureSet[] = [];
    const targets: number[] = [];
    for (const feature of new FeatureEngineeringService(false).extractFeatures(candles, symbol)) {
        const i = indexByTime.get(feature.timestamp) as number;
        if (i + 1 >= candles.length) continue;
        features.push(feature);
        targets.push((candles[i + 1].close - candles[i].close) / candles[i].close);
    }
    return { features, targets };
}

export function scoreMatrix(matrix: number[][]): { samples: number; accuracy: number; baseline: number } {
    const perActual = matrix.map((row) => row.reduce((a, b) => a + b, 0));
    const samples = perActual.reduce((a, b) => a + b, 0);
    if (samples === 0) return { samples: 0, accuracy: 0, baseline: 0 };
    return {
        samples,
        accuracy: matrix.reduce((sum, row, i) => sum + row[i], 0) / samples,
        baseline: Math.max(...perActual) / samples,
    };
}

export async function trainGru(options: {
    symbol: string;
    candles: OHLCVCandle[];
    epochs?: number;
    patience?: number;
    walkForward?: boolean;
    root?: string;
}): Promise<GruMeta> {
    const { symbol, candles, epochs = 40, patience = 5 } = options;
    const { features, targets } = buildTrainingSet(candles, symbol);
    if (features.length < 300) {
        throw new Error(`Not enough data to train: ${features.length} samples, need at least 300`);
    }

    const model = new SimpleGRUModel();
    const result = await model.trainWithSplit(features, targets, epochs, patience);
    const score = scoreMatrix(result.confusionMatrix);
    const meta: GruMeta = {
        symbol,
        timeframe: GRU_TIMEFRAME,
        trainedAt: new Date().toISOString(),
        from: candles[0].timestamp,
        to: candles[candles.length - 1].timestamp,
        samples: features.length,
        bestEpoch: result.bestEpoch,
        testAccuracy: score.accuracy,
        testSamples: score.samples,
        baselineAccuracy: score.baseline,
        confusionMatrix: result.confusionMatrix,
    };

    if (options.walkForward) {
        // Its own model: walk-forward rebuilds the network for every window.
        const windowSize = Math.floor(features.length / 2);
        const summary = await new SimpleGRUModel().walkForwardValidate(
            features, targets, windowSize, Math.floor(windowSize / 4), 10,
        );
        meta.walkForward = {
            windows: summary.windowCount,
            meanAccuracy: summary.meanAccuracy,
            worstAccuracy: summary.worstAccuracy,
            bestAccuracy: summary.bestAccuracy,
        };
    }

    await model.saveModel(gruDir(symbol, options.root), meta as unknown as Record<string, unknown>);
    return meta;
}
