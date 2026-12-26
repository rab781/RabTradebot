import { toMlView, toSentimentView } from '../src/services/analysisViews';
import { gaugeArc } from '../src/web/src/format';

const article = (sentimentScore: number, authorityWeight = 1, day = 1) => ({
    title: `t${day}`, source: 's', publishedAt: new Date(Date.UTC(2026, 11, day)), sentimentScore, authorityWeight,
});

describe('toSentimentView', () => {
    it('weights the sign of each article by its source and stays within -1..+1', () => {
        const v = toSentimentView('BTCUSDT', new Date(0), [article(3, 1.5), article(-1, 1), article(0, 1)]);
        expect(v.score).toBeCloseTo(0.5 / 3.5);
        expect([v.positive, v.negative, v.neutral]).toEqual([1, 1, 1]);
        expect(toSentimentView('X', null, [article(-9), article(-2)]).score).toBe(-1);
    });

    it('has no score without articles and lists the newest first', () => {
        expect(toSentimentView('BTCUSDT', null, [])).toMatchObject({ score: null, fetchedAt: null, articles: [] });
        const v = toSentimentView('BTCUSDT', new Date(0), [article(1, 1, 1), article(-1, 1, 3), article(0, 1, 2)]);
        expect(v.articles.map((a) => a.title)).toEqual(['t3', 't2', 't1']);
        expect(v.articles.map((a) => a.sentiment)).toEqual(['negative', 'neutral', 'positive']);
    });
});

describe('toMlView', () => {
    const p = (predictedDirection: string, actualDirection: string) => ({
        predictedDirection, actualDirection, wasCorrect: predictedDirection === actualDirection, confidence: 0.6,
    });

    it('reports nothing instead of 0% when no prediction was checked', () => {
        expect(toMlView([], 3)).toMatchObject({ checked: 0, pending: 3, accuracy: null, avgConfidence: null, recentAccuracy: null });
    });

    it('counts predicted against actual direction', () => {
        const v = toMlView([p('UP', 'UP'), p('UP', 'DOWN'), p('NEUTRAL', 'NEUTRAL'), p('DOWN', 'UP')], 0);
        expect(v.accuracy).toBe(0.5);
        expect(v.matrix).toEqual([[1, 1, 0], [1, 0, 0], [0, 0, 1]]);
    });

    it('uses the newest 20 for the recent accuracy', () => {
        const rows = [...Array(20).fill(p('UP', 'UP')), ...Array(20).fill(p('UP', 'DOWN'))];
        expect(toMlView(rows, 0)).toMatchObject({ accuracy: 0.5, recentAccuracy: 1 });
    });
});

describe('gaugeArc', () => {
    it('draws half a ring for 0.5 and mirrors negative scores', () => {
        const [filled, around] = gaugeArc(-0.5, 42).dash.split(' ').map(Number);
        expect(filled / around).toBeCloseTo(0.5, 2);
        expect(gaugeArc(-0.5, 42).mirrored).toBe(true);
        expect(gaugeArc(0.5, 42).mirrored).toBe(false);
    });
});
