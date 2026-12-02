import { scoreSentimentAccuracy, dailyBarsFromKlines, utcDay } from '../src/services/newsScoring';

describe('F10-17 sentiment accuracy', () => {
    test('a day counts when the sentiment sign matches the price direction', () => {
        const result = scoreSentimentAccuracy(
            [{ day: '2026-11-01', sentimentScore: 2 }],
            [{ day: '2026-11-01', changePct: 1.5 }]
        );
        expect(result).toEqual({ evaluated: 1, correct: 1, accuracyPct: 100 });
    });

    test('a wrong sign is counted as evaluated but not correct', () => {
        const result = scoreSentimentAccuracy(
            [{ day: '2026-11-01', sentimentScore: -2 }],
            [{ day: '2026-11-01', changePct: 1.5 }]
        );
        expect(result).toEqual({ evaluated: 1, correct: 0, accuracyPct: 0 });
    });

    test('weak sentiment, flat price and days without articles are skipped', () => {
        const result = scoreSentimentAccuracy(
            [
                { day: '2026-11-01', sentimentScore: 0.2 },
                { day: '2026-11-02', sentimentScore: 3 },
            ],
            [
                { day: '2026-11-01', changePct: 2 },
                { day: '2026-11-02', changePct: 0 },
                { day: '2026-11-03', changePct: 1 },
            ]
        );
        expect(result).toEqual({ evaluated: 0, correct: 0, accuracyPct: null });
    });

    test('daily sentiment is the average of that day\'s articles', () => {
        const result = scoreSentimentAccuracy(
            [
                { day: '2026-11-01', sentimentScore: 4 },
                { day: '2026-11-01', sentimentScore: -1 },
            ],
            [{ day: '2026-11-01', changePct: -0.5 }]
        );
        // average = 1.5 (bullish), price fell: wrong.
        expect(result.correct).toBe(0);
        expect(result.evaluated).toBe(1);
    });

    test('accuracy is rounded to one decimal', () => {
        const samples = [
            { day: '2026-11-01', sentimentScore: 1 },
            { day: '2026-11-02', sentimentScore: 1 },
            { day: '2026-11-03', sentimentScore: 1 },
        ];
        const bars = [
            { day: '2026-11-01', changePct: 1 },
            { day: '2026-11-02', changePct: 1 },
            { day: '2026-11-03', changePct: -1 },
        ];
        expect(scoreSentimentAccuracy(samples, bars).accuracyPct).toBe(66.7);
    });
});

describe('F10-17 kline conversion', () => {
    test('turns Binance kline rows into daily percentage moves', () => {
        const openTime = Date.UTC(2026, 10, 1);
        const bars = dailyBarsFromKlines([[openTime, '100', '110', '95', '105', '0']]);
        expect(bars).toEqual([{ day: '2026-11-01', changePct: 5 }]);
    });

    test('skips malformed rows', () => {
        expect(dailyBarsFromKlines([[1, '0', '1', '0', '1'], null as any])).toEqual([]);
    });

    test('utcDay formats in UTC', () => {
        expect(utcDay(new Date(Date.UTC(2026, 0, 9, 23, 59)))).toBe('2026-01-09');
    });
});
