import { formatAnalysisSummary } from '../src/services/simpleComprehensiveAnalyzer';

describe('F9-17 / F9-18 analysis summary log', () => {
    test('starts with the ANALYZE:DONE marker, symbol and total time', () => {
        const text = formatAnalysisSummary({
            symbol: 'XRPUSDT',
            totalMs: 4521,
            timingsMs: { candles_5m: 320, support_resistance: 410 },
            supports: 3,
            resistances: 5,
        });
        expect(text.split('\n')[0]).toBe('[ANALYZE:DONE] symbol=XRPUSDT total_time=4521ms');
    });

    test('includes support and resistance counts', () => {
        const text = formatAnalysisSummary({
            symbol: 'XRPUSDT',
            totalMs: 1,
            timingsMs: {},
            supports: 3,
            resistances: 5,
        });
        expect(text).toContain('sr_supports=3 sr_resistances=5');
    });

    test('lists each component timing in milliseconds', () => {
        const text = formatAnalysisSummary({
            symbol: 'XRPUSDT',
            totalMs: 900,
            timingsMs: { candles_5m: 320, volume: 45 },
            supports: 0,
            resistances: 0,
        });
        expect(text).toContain('candles_5m=320ms volume=45ms');
    });
});
