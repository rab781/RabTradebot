/** F8-19: news sentiment and ML accuracy for the dashboard, computed from stored rows only. */

export interface StoredArticle {
    title: string;
    source: string;
    publishedAt: Date;
    sentimentScore: number;
    authorityWeight: number;
}

export interface SentimentView {
    symbol: string;
    /** When the bot last collected news for this symbol; null when it never did. */
    fetchedAt: string | null;
    /** -1 (all negative) to +1 (all positive), weighted by source authority. Null without articles. */
    score: number | null;
    positive: number;
    negative: number;
    neutral: number;
    articles: Array<{ title: string; source: string; publishedAt: string; sentiment: 'positive' | 'negative' | 'neutral' }>;
}

export function toSentimentView(symbol: string, fetchedAt: Date | null, rows: StoredArticle[]): SentimentView {
    let positive = 0;
    let negative = 0;
    let signed = 0;
    let total = 0;
    for (const r of rows) {
        const sign = Math.sign(r.sentimentScore);
        if (sign > 0) positive++;
        else if (sign < 0) negative++;
        signed += sign * r.authorityWeight;
        total += r.authorityWeight;
    }
    return {
        symbol,
        fetchedAt: fetchedAt ? fetchedAt.toISOString() : null,
        score: total > 0 ? signed / total : null,
        positive,
        negative,
        neutral: rows.length - positive - negative,
        articles: [...rows]
            .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
            .slice(0, 10)
            .map((r) => ({
                title: r.title,
                source: r.source,
                publishedAt: r.publishedAt.toISOString(),
                sentiment: r.sentimentScore > 0 ? 'positive' : r.sentimentScore < 0 ? 'negative' : 'neutral',
            })),
    };
}

export const DIRECTIONS = ['UP', 'DOWN', 'NEUTRAL'] as const;
const RECENT = 20;

export interface CheckedPrediction {
    predictedDirection: string;
    actualDirection: string | null;
    wasCorrect: boolean | null;
    confidence: number;
}

export interface MlView {
    checked: number;
    correct: number;
    /** Predictions whose outcome has not been checked yet. */
    pending: number;
    accuracy: number | null; // fraction
    avgConfidence: number | null; // fraction
    /** Accuracy of the newest 20 checked predictions; null until there are 20. */
    recentAccuracy: number | null;
    /** matrix[predicted][actual], both in DIRECTIONS order. */
    matrix: number[][];
}

/** `rows` holds checked predictions, newest first. */
export function toMlView(rows: CheckedPrediction[], pending: number): MlView {
    const hits = (list: CheckedPrediction[]) => list.filter((r) => r.wasCorrect).length;
    const matrix = DIRECTIONS.map((predicted) =>
        DIRECTIONS.map(
            (actual) => rows.filter((r) => r.predictedDirection === predicted && r.actualDirection === actual).length
        )
    );
    return {
        checked: rows.length,
        correct: hits(rows),
        pending,
        accuracy: rows.length ? hits(rows) / rows.length : null,
        avgConfidence: rows.length ? rows.reduce((s, r) => s + r.confidence, 0) / rows.length : null,
        recentAccuracy: rows.length >= RECENT ? hits(rows.slice(0, RECENT)) / RECENT : null,
        matrix,
    };
}
