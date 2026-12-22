import { display, equityPath, formatDuration, formatMoney, formatPct, localDayIso, monthlyGrid, monthlyOutcomes, normalizeSymbol, sortBy, toCsv, toneOf } from '../src/web/src/format';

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

    it('counts wins, losses and breakeven per month, keeping empty months', () => {
        const months = monthlyOutcomes([
            { time: '2025-11-03T00:00:00.000Z', equity: 10 },
            { time: '2025-11-20T00:00:00.000Z', equity: 4 },
            { time: '2026-01-05T00:00:00.000Z', equity: 4 + 1e-13 },
            { time: '2026-01-06T00:00:00.000Z', equity: 9 },
        ]);
        expect(months).toEqual([
            { month: '2025-11', wins: 1, losses: 1, breakeven: 0 },
            { month: '2025-12', wins: 0, losses: 0, breakeven: 0 },
            { month: '2026-01', wins: 1, losses: 0, breakeven: 1 },
        ]);
        expect(monthlyOutcomes([])).toEqual([]);
    });

    it('sorts numbers by value and keeps missing values last', () => {
        const rows = [{ v: 9 }, { v: null }, { v: 10 }, { v: -1 }];
        expect(sortBy(rows, (r) => r.v, true).map((r) => r.v)).toEqual([10, 9, -1, null]);
        expect(sortBy(rows, (r) => r.v, false).map((r) => r.v)).toEqual([-1, 9, 10, null]);
    });

    it('turns a picked day into local midnight', () => {
        expect(localDayIso('2026-12-31', 1)).toBe(new Date(2027, 0, 1).toISOString());
        expect(localDayIso('')).toBeNull();
    });

    it('lays monthly returns out by year, newest first, with gaps as null', () => {
        const grid = monthlyGrid([
            { month: '2025-12', profit: -8 },
            { month: '2026-01', profit: 5 },
            { month: '2026-03', profit: 1 },
        ]);
        expect(grid.maxAbs).toBe(8);
        expect(grid.years.map((y) => [y.year, y.total])).toEqual([['2026', 6], ['2025', -8]]);
        expect(grid.years[0].months.slice(0, 3)).toEqual([5, null, 1]);
        expect(grid.years[1].months[11]).toBe(-8);
        expect(monthlyGrid([])).toEqual({ years: [], maxAbs: 0 });
    });
});
