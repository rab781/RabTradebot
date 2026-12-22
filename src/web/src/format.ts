// Pure formatting helpers (no DOM), shared by every page and unit-tested in tests/.

/** Null, undefined and empty strings show as an em dash, like the operator view. */
export function display(value: unknown): string {
    return value === null || value === undefined || value === '' ? '—' : String(value);
}

export function formatNumber(value: unknown, maximumFractionDigits = 8): string {
    const n = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(n)
        ? n.toLocaleString(undefined, { maximumFractionDigits })
        : '—';
}

/** Money in the quote currency with two decimals and an explicit sign when asked. */
export function formatMoney(value: unknown, signed = false): string {
    const n = Number(value);
    if (value === null || value === undefined || !Number.isFinite(n)) return '—';
    const text = Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (!signed) return (n < 0 ? '-' : '') + text;
    return (n > 0 ? '+' : n < 0 ? '-' : '') + text;
}

/** `value` is already a percentage (12.5 means 12.5%). */
export function formatPct(value: unknown, signed = false, digits = 2): string {
    const n = Number(value);
    if (value === null || value === undefined || !Number.isFinite(n)) return '—';
    const sign = signed && n > 0 ? '+' : '';
    return `${sign}${n.toFixed(digits)}%`;
}

/** `value` is a fraction (0.125 means 12.5%). */
export function formatFractionPct(value: unknown, digits = 1): string {
    const n = Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? '—' : `${(n * 100).toFixed(digits)}%`;
}

export function formatTime(value: unknown): string {
    if (value === null || value === undefined || value === '') return '—';
    const d = new Date(String(value));
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

export function formatDuration(ms: unknown): string {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    const minutes = Math.floor(n / 60_000);
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes % 60}m`;
    return `${minutes}m`;
}

/** Tone for a signed number: good above zero, bad below, neutral otherwise. */
export function toneOf(value: unknown): 'good' | 'bad' | 'neutral' {
    const n = Number(value);
    if (value === null || value === undefined || !Number.isFinite(n) || n === 0) return 'neutral';
    return n > 0 ? 'good' : 'bad';
}

export function normalizeSymbol(value: string): string | null {
    const symbol = value.trim().toUpperCase();
    return /^[A-Z0-9]{5,20}$/.test(symbol) ? symbol : null;
}

/** RFC 4180 CSV: fields with a comma, quote or line break are quoted, quotes doubled. */
export function toCsv(header: string[], rows: unknown[][]): string {
    const cell = (v: unknown): string => {
        const s = v === null || v === undefined ? '' : String(v);
        // Neutralise spreadsheet formulas (=, +, -, @) so an exported file cannot run code when opened.
        const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
        return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export interface MonthlyGrid {
    years: Array<{ year: string; months: Array<number | null>; total: number }>;
    /** Largest absolute month, for scaling the cell colours. */
    maxAbs: number;
}

/** Arranges YYYY-MM totals as one row of 12 months per year, newest year first. Null means no closed trade. */
export function monthlyGrid(returns: Array<{ month: string; profit: number }>): MonthlyGrid {
    const byYear = new Map<string, Array<number | null>>();
    let maxAbs = 0;
    for (const { month, profit } of returns) {
        const [year, mm] = month.split('-');
        const row = byYear.get(year) ?? new Array<number | null>(12).fill(null);
        row[Number(mm) - 1] = profit;
        byYear.set(year, row);
        maxAbs = Math.max(maxAbs, Math.abs(profit));
    }
    const years = [...byYear]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([year, months]) => ({ year, months, total: months.reduce<number>((s, v) => s + (v ?? 0), 0) }));
    return { years, maxAbs };
}

export interface EquityPoint {
    time: string;
    equity: number;
}

/** Maps an equity curve onto an SVG viewBox. Returns the polyline points and the zero line's y. */
export function equityPath(
    points: EquityPoint[],
    width: number,
    height: number,
    pad = 8
): { points: string; zeroY: number | null; min: number; max: number } {
    if (points.length === 0) return { points: '', zeroY: null, min: 0, max: 0 };
    // Start the line at zero so the first trade's result is visible as a step.
    const values = [0, ...points.map((p) => p.equity)];
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const stepX = (width - pad * 2) / (values.length - 1);
    const y = (v: number) => pad + (height - pad * 2) * (1 - (v - min) / span);
    const coords = values.map((v, i) => `${(pad + i * stepX).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    return { points: coords, zeroY: min <= 0 && max >= 0 ? Number(y(0).toFixed(1)) : null, min, max };
}
