import { display, equityPath, formatDuration, formatMoney, formatPct, normalizeSymbol, toCsv, toneOf } from '../src/web/src/format';

describe('web dashboard formatting', () => {
    it('shows missing values as an em dash', () => {
        expect(display(null)).toBe('—');
        expect(display('')).toBe('—');
        expect(formatMoney(undefined)).toBe('—');
        expect(formatPct(null)).toBe('—');
    });

    it('signs money and percentages only when asked', () => {
        expect(formatMoney(12.5, true)).toMatch(/^\+12[.,]50$/);
        expect(formatMoney(-3, true)).toMatch(/^-3[.,]00$/);
        expect(formatMoney(0, true)).toMatch(/^0[.,]00$/);
        expect(formatPct(4.25, true)).toBe('+4.25%');
        expect(formatPct(-1, true)).toBe('-1.00%');
    });

    it('formats durations and tones', () => {
        expect(formatDuration(90 * 60_000)).toBe('1h 30m');
        expect(formatDuration(26 * 3_600_000)).toBe('1d 2h');
        expect(toneOf(1)).toBe('good');
        expect(toneOf(-1)).toBe('bad');
        expect(toneOf(null)).toBe('neutral');
    });

    it('accepts only exchange-style symbols', () => {
        expect(normalizeSymbol(' btcusdt ')).toBe('BTCUSDT');
        expect(normalizeSymbol('BTC/USDT')).toBeNull();
    });

    it('writes CSV that quotes separators and defuses formulas', () => {
        const csv = toCsv(['a', 'b'], [['x,y', 'say "hi"'], ['=HYPERLINK("x")', -5], [null, '@cmd']]);
        expect(csv).toBe('a,b\r\n"x,y","say ""hi"""\r\n"\'=HYPERLINK(""x"")",-5\r\n,\'@cmd\r\n');
    });

    it('maps an equity curve onto the chart box, starting from zero', () => {
        const path = equityPath(
            [
                { time: 't1', equity: 10 },
                { time: 't2', equity: -10 },
            ],
            100,
            50,
            0
        );
        expect(path.points).toBe('0.0,25.0 50.0,0.0 100.0,50.0');
        expect(path.zeroY).toBe(25);
        expect(equityPath([], 100, 50).points).toBe('');
    });
});
