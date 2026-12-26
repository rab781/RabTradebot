import { GruMeta } from '../ml/gruTraining';
import type { MlForecast } from './mlPredictor';

export interface PredictionStats {
    total: number;
    correct: number;
    /** Percent; null when nothing has been checked, which is not the same as 0% correct. */
    accuracy: number | null;
    /** Percent correct when always giving the most common outcome of the same predictions. */
    baseline: number | null;
    avgConfidence: number;
}

export function toPredictionStats(
    rows: Array<{ wasCorrect: boolean | null; actualDirection: string | null; confidence: number }>,
): PredictionStats {
    if (rows.length === 0) return { total: 0, correct: 0, accuracy: null, baseline: null, avgConfidence: 0 };
    const correct = rows.filter((row) => row.wasCorrect).length;
    const outcomes = new Map<string, number>();
    for (const row of rows) {
        const actual = row.actualDirection ?? '';
        outcomes.set(actual, (outcomes.get(actual) ?? 0) + 1);
    }
    return {
        total: rows.length,
        correct,
        accuracy: (correct / rows.length) * 100,
        baseline: (Math.max(...outcomes.values()) / rows.length) * 100,
        avgConfidence: rows.reduce((sum, row) => sum + row.confidence, 0) / rows.length,
    };
}

export function formatStats(stats: PredictionStats): string {
    if (stats.accuracy === null || stats.baseline === null) return 'No checked predictions yet';
    return [
        `Accuracy: ${stats.accuracy.toFixed(1)}% (${stats.correct} of ${stats.total})`,
        `Always guessing the most common outcome: ${stats.baseline.toFixed(1)}%`,
        `Avg Confidence: ${(stats.avgConfidence * 100).toFixed(1)}%`,
    ].join('\n');
}

const percent = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`;

/** What the test after training showed, and what it means. */
export function formatModelTest(meta: GruMeta): string {
    const better = meta.testAccuracy > meta.baselineAccuracy;
    return [
        `Test accuracy: ${percent(meta.testAccuracy)} on ${meta.testSamples} hours it had never seen`,
        `Always guessing the most common outcome: ${percent(meta.baselineAccuracy)}`,
        better
            ? 'The model did better than that simple guess in this one test.'
            : '⚠️ The model did not beat that simple guess, so do not rely on it.',
    ].join('\n');
}

const DIRECTION = {
    UP: '🟢 UP (more than +0.3%)',
    DOWN: '🔴 DOWN (more than -0.3%)',
    NEUTRAL: '⚪ FLAT (within ±0.3%)',
} as const;

export function formatForecast({ symbol, prediction, price, meta }: MlForecast): string {
    const [up, down, flat] = prediction.probabilities;
    return `🧠 ML FORECAST - ${symbol}, this hour

${DIRECTION[prediction.predictedClass]}
Up ${percent(up)} | Down ${percent(down)} | Flat ${percent(flat)}
From price: $${price.toLocaleString('en-US')}

📊 Model trained ${meta.trainedAt.slice(0, 10)}
${formatModelTest(meta)}

ℹ️ Live trading does not use this forecast.`;
}
