// Equity curve as inline SVG, shared by the Portfolio and Backtest pages.
import { EquityPoint, equityPath, formatMoney } from './format';
import { byId, setText } from './ui';

const CHART_W = 800;
const CHART_H = 220;
const SVG_NS = 'http://www.w3.org/2000/svg';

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
