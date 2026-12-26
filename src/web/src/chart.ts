// Charts as inline SVG: the equity curve shared by the Portfolio and Backtest pages,
// the monthly win/loss bars of a backtest, and the price line of an open position.
import { EquityPoint, equityPath, formatMoney, gaugeArc, formatNumber, MonthlyOutcome, sparklinePath } from './format';
import { byId, setText } from './ui';

const CHART_W = 800;
const CHART_H = 220;
const BARS_H = 140;
const SVG_NS = 'http://www.w3.org/2000/svg';

const GAUGE_R = 42;

/** Ring for a sentiment score of -1..+1; without a score only the empty ring is drawn. */
export function renderGauge(id: string, score: number | null): void {
    const svg = byId(id) as unknown as SVGSVGElement;
    svg.replaceChildren();
    const text = score === null ? '—' : `${score > 0 ? '+' : ''}${score.toFixed(2)}`;
    svg.setAttribute('aria-label', score === null ? 'No sentiment score' : `Sentiment score ${text}, from -1 to +1`);
    const ring = (className: string) => {
        const c = document.createElementNS(SVG_NS, 'circle');
        c.setAttribute('class', className);
        c.setAttribute('cx', '50');
        c.setAttribute('cy', '50');
        c.setAttribute('r', String(GAUGE_R));
        svg.appendChild(c);
        return c;
    };
    ring('track');
    if (score) {
        const arc = gaugeArc(score, GAUGE_R);
        const c = ring(score > 0 ? 'arc-good' : 'arc-bad');
        c.setAttribute('stroke-dasharray', arc.dash);
        c.setAttribute('transform', `${arc.mirrored ? 'translate(100 0) scale(-1 1) ' : ''}rotate(-90 50 50)`);
    }
    const label = document.createElementNS(SVG_NS, 'text');
    label.setAttribute('x', '50');
    label.setAttribute('y', '50');
    label.textContent = text;
    svg.appendChild(label);
}

/** Static markup for one chart; `id` and `label` are literals from the page templates. */
export function equityChartMarkup(id: string, label: string): string {
    return `
    <svg id="${id}" class="equity-chart" viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" role="img" aria-label="${label}"></svg>
    <div class="chart-scale muted"><span id="${id}Min">—</span><span id="${id}Max">—</span></div>`;
}

/** Draws cumulative profit (starting from zero) into the chart created by equityChartMarkup. */
export function renderEquityChart(id: string, curve: EquityPoint[], emptyText: string): void {
    const svg = byId(id) as unknown as SVGSVGElement;
    svg.replaceChildren();
    const path = equityPath(curve, CHART_W, CHART_H);
    if (!path.points) {
        const text = document.createElementNS(SVG_NS, 'text');
        text.setAttribute('x', String(CHART_W / 2));
        text.setAttribute('y', String(CHART_H / 2));
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('fill', 'currentColor');
        text.setAttribute('class', 'muted');
        text.textContent = emptyText;
        svg.appendChild(text);
    } else {
        if (path.zeroY !== null) {
            const zero = document.createElementNS(SVG_NS, 'line');
            zero.setAttribute('class', 'zero');
            zero.setAttribute('x1', '0');
            zero.setAttribute('x2', String(CHART_W));
            zero.setAttribute('y1', String(path.zeroY));
            zero.setAttribute('y2', String(path.zeroY));
            svg.appendChild(zero);
        }
        const line = document.createElementNS(SVG_NS, 'polyline');
        line.setAttribute('class', 'line');
        line.setAttribute('points', path.points);
        svg.appendChild(line);
    }
    setText(byId(`${id}Min`), path.points ? `Low ${formatMoney(path.min, true)} USDT` : '—');
    setText(byId(`${id}Max`), path.points ? `High ${formatMoney(path.max, true)} USDT` : '—');
}

export function outcomeChartMarkup(id: string, label: string): string {
    return `
    <svg id="${id}" class="equity-chart outcome-chart" viewBox="0 0 ${CHART_W} ${BARS_H}" preserveAspectRatio="none" role="img" aria-label="${label}"></svg>
    <div class="chart-scale muted"><span id="${id}First">—</span><span id="${id}Note">—</span><span id="${id}Last">—</span></div>`;
}

/** One bar per month: wins (then breakeven) above the line, losses below. Direction carries the meaning, colour repeats it. */
export function renderOutcomeChart(id: string, months: MonthlyOutcome[]): void {
    const svg = byId(id) as unknown as SVGSVGElement;
    svg.replaceChildren();
    const up = Math.max(0, ...months.map((m) => m.wins + m.breakeven));
    const down = Math.max(0, ...months.map((m) => m.losses));
    const pad = 8;
    const unit = (BARS_H - pad * 2) / (up + down || 1);
    const axis = pad + up * unit;
    const slot = (CHART_W - pad * 2) / (months.length || 1);

    months.forEach((m, i) => {
        const group = document.createElementNS(SVG_NS, 'g');
        const title = document.createElementNS(SVG_NS, 'title');
        title.textContent = `${m.month}: ${m.wins} won, ${m.losses} lost, ${m.breakeven} breakeven`;
        group.appendChild(title);
        const bar = (cls: string, y: number, count: number) => {
            if (!count) return;
            const rect = document.createElementNS(SVG_NS, 'rect');
            rect.setAttribute('class', cls);
            rect.setAttribute('x', (pad + i * slot + slot * 0.1).toFixed(1));
            rect.setAttribute('width', (slot * 0.8).toFixed(1));
            rect.setAttribute('y', y.toFixed(1));
            rect.setAttribute('height', (count * unit).toFixed(1));
            group.appendChild(rect);
        };
        bar('bar-win', axis - m.wins * unit, m.wins);
        bar('bar-even', axis - (m.wins + m.breakeven) * unit, m.breakeven);
        bar('bar-loss', axis, m.losses);
        svg.appendChild(group);
    });
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('class', 'axis');
    line.setAttribute('x1', '0');
    line.setAttribute('x2', String(CHART_W));
    line.setAttribute('y1', axis.toFixed(1));
    line.setAttribute('y2', axis.toFixed(1));
    svg.appendChild(line);

    setText(byId(`${id}First`), months.length ? months[0].month : '—');
    setText(byId(`${id}Last`), months.length ? months[months.length - 1].month : '—');
    setText(byId(`${id}Note`), `Most in one month: ${up} above the line, ${down} below`);
}

const SPARK_W = 120;
const SPARK_H = 32;

/** F8-17: recent prices of one position, with a dashed line at the entry price. Null when there is too little data. */
export function priceSparkline(symbol: string, prices: number[], entry: number): SVGSVGElement | null {
    const path = sparklinePath(prices, entry, SPARK_W, SPARK_H);
    if (!path) return null;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'equity-chart sparkline');
    svg.setAttribute('viewBox', `0 0 ${SPARK_W} ${SPARK_H}`);
    svg.setAttribute('role', 'img');
    const label = `${symbol}, last 48 hours: low ${formatNumber(Math.min(...prices))}, high ${formatNumber(Math.max(...prices))}. Dashed line: entry ${formatNumber(entry)}`;
    svg.setAttribute('aria-label', label);
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = label;
    const zero = document.createElementNS(SVG_NS, 'line');
    zero.setAttribute('class', 'entry');
    zero.setAttribute('x1', '0');
    zero.setAttribute('x2', String(SPARK_W));
    zero.setAttribute('y1', String(path.entryY));
    zero.setAttribute('y2', String(path.entryY));
    const line = document.createElementNS(SVG_NS, 'polyline');
    line.setAttribute('class', 'line');
    line.setAttribute('points', path.points);
    svg.append(title, zero, line);
    return svg;
}
