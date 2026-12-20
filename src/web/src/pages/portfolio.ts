// F8-23/F8-24: performance from closed trades, equity curve, trade history with a
// symbol filter, CSV export.
import type { Page } from '../main';
import { describeApiError, getJson, PerformanceView, TradeView } from '../api';
import {
    equityPath,
    formatDuration,
    formatFractionPct,
    formatMoney,
    formatNumber,
    formatPct,
    formatTime,
    normalizeSymbol,
    toCsv,
    toneOf,
} from '../format';
import { addEmptyRow, addRow, byId, clear, mountTemplate, setBanner, setText } from '../ui';

const PAGE_SIZE = 50;
const CHART_W = 800;
const CHART_H = 220;
const SVG_NS = 'http://www.w3.org/2000/svg';

const TEMPLATE = `
  <section class="metrics">
    <article class="card metric"><span class="label">TOTAL RETURN (USDT)</span><strong id="mReturn">—</strong><small class="muted" id="mClosed">—</small></article>
    <article class="card metric"><span class="label">WIN RATE</span><strong id="mWin">—</strong><small class="muted">Closed trades with profit</small></article>
    <article class="card metric"><span class="label">PROFIT FACTOR</span><strong id="mPf">—</strong><small class="muted">Gross profit / gross loss</small></article>
    <article class="card metric"><span class="label">MAX DRAWDOWN</span><strong id="mDd">—</strong><small class="muted" id="mSharpe">—</small></article>
  </section>

  <section class="card">
    <div class="title-row"><h2>Equity curve</h2><span class="badge neutral">CLOSED TRADES</span></div>
    <svg id="equityChart" class="equity-chart" viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" role="img" aria-label="Cumulative profit over closed trades"></svg>
    <div class="chart-scale muted"><span id="chartMin">—</span><span id="chartMax">—</span></div>
  </section>

  <section class="card">
    <div class="title-row"><h2>Trade history</h2><span id="historyCount" class="badge neutral">0</span></div>
    <div class="symbol-row">
      <label for="symbolFilter" class="muted">Symbol</label>
      <input id="symbolFilter" type="text" maxlength="20" placeholder="All" />
      <button id="applyFilter" type="button">Apply</button>
      <button id="exportCsv" type="button">Export CSV</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>P&amp;L %</th><th>Held</th><th>Strategy</th></tr></thead>
        <tbody id="historyBody"></tbody>
      </table>
    </div>
    <button id="loadMore" class="load-more" type="button" hidden>Load more</button>
  </section>
`;

function tradesUrl(symbol: string | null, offset: number): string {
    const q = new URLSearchParams({ status: 'closed', limit: String(PAGE_SIZE), offset: String(offset) });
    if (symbol) q.set('symbol', symbol);
    return `/api/trades?${q.toString()}`;
}

export function createPage(): Page {
    let symbol: string | null = null;
    let trades: TradeView[] = [];
    let hasMore = false;

    function renderPerformance(p: PerformanceView): void {
        const ret = byId('mReturn');
        ret.textContent = formatMoney(p.totalReturn, true);
        ret.classList.toggle('value-good', toneOf(p.totalReturn) === 'good');
        ret.classList.toggle('value-bad', toneOf(p.totalReturn) === 'bad');
        setText(byId('mClosed'), `${p.closedTrades} closed trades`);
        setText(byId('mWin'), formatFractionPct(p.winRate));
        setText(byId('mPf'), p.profitFactor === null ? (p.closedTrades > 0 ? 'No losses' : '—') : formatNumber(p.profitFactor, 2));
        setText(byId('mDd'), `${formatMoney(p.maxDrawdown)}${p.maxDrawdownPct !== null ? ` (${formatPct(p.maxDrawdownPct)})` : ''}`);
        setText(byId('mSharpe'), `Sharpe per trade: ${p.sharpeRatio === null ? '—' : formatNumber(p.sharpeRatio, 2)}`);

        const svg = byId('equityChart') as unknown as SVGSVGElement;
        svg.replaceChildren();
        const path = equityPath(p.equityCurve, CHART_W, CHART_H);
        if (!path.points) {
            const text = document.createElementNS(SVG_NS, 'text');
            text.setAttribute('x', String(CHART_W / 2));
            text.setAttribute('y', String(CHART_H / 2));
            text.setAttribute('text-anchor', 'middle');
            text.setAttribute('fill', 'currentColor');
            text.setAttribute('class', 'muted');
            text.textContent = 'No closed trades yet.';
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
        setText(byId('chartMin'), path.points ? `Low ${formatMoney(path.min, true)} USDT` : '—');
        setText(byId('chartMax'), path.points ? `High ${formatMoney(path.max, true)} USDT` : '—');
    }

    function renderTrades(): void {
        const body = byId('historyBody');
        clear(body);
        setText(byId('historyCount'), `${trades.length}${hasMore ? '+' : ''}`);
        byId('loadMore').hidden = !hasMore;
        if (!trades.length) {
            addEmptyRow(body, 10, symbol ? `No closed trades for ${symbol}.` : 'No closed trades yet.');
            return;
        }
        for (const t of trades) {
            addRow(body, [
                formatTime(t.exitTime),
                t.symbol,
                t.side,
                formatNumber(t.quantity),
                formatNumber(t.entryPrice),
                formatNumber(t.exitPrice),
                { text: formatMoney(t.profit, true), tone: toneOf(t.profit) },
                formatPct(t.profitPct, true),
                formatDuration(t.duration),
                t.strategyName ?? '—',
            ]);
        }
    }

    async function loadFirstPage(): Promise<void> {
        const page = await getJson<TradeView[]>(tradesUrl(symbol, 0));
        trades = page;
        hasMore = page.length === PAGE_SIZE;
        renderTrades();
    }

    async function loadMore(): Promise<void> {
        const button = byId<HTMLButtonElement>('loadMore');
        button.disabled = true;
        try {
            const page = await getJson<TradeView[]>(tradesUrl(symbol, trades.length));
            trades = trades.concat(page);
            hasMore = page.length === PAGE_SIZE;
            renderTrades();
        } catch (error) {
            setBanner(`Could not load more trades: ${describeApiError(error)}`, true);
        } finally {
            button.disabled = false;
        }
    }

    function applyFilter(): void {
        const input = byId<HTMLInputElement>('symbolFilter');
        const raw = input.value.trim();
        if (raw && !normalizeSymbol(raw)) {
            setBanner('Symbol must be 5-20 letters or digits, for example BTCUSDT.', true);
            return;
        }
        symbol = raw ? normalizeSymbol(raw) : null;
        void loadFirstPage().catch((error) => setBanner(`Could not load trades: ${describeApiError(error)}`, true));
    }

    function exportCsv(): void {
        const csv = toCsv(
            ['exitTime', 'entryTime', 'symbol', 'side', 'quantity', 'entryPrice', 'exitPrice', 'profit', 'profitPct', 'strategy'],
            trades.map((t) => [t.exitTime, t.entryTime, t.symbol, t.side, t.quantity, t.entryPrice, t.exitPrice, t.profit, t.profitPct, t.strategyName])
        );
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `rabtradebot-trades${symbol ? `-${symbol}` : ''}-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    }

    return {
        title: 'Portfolio',
        subtitle: 'Performance of closed live trades. The CSV export holds the rows loaded below.',
        pollMs: 30_000,
        loadedText: 'Portfolio loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            const input = byId<HTMLInputElement>('symbolFilter');
            input.addEventListener('input', () => (input.value = input.value.toUpperCase()));
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') applyFilter();
            });
            byId('applyFilter').addEventListener('click', applyFilter);
            byId('exportCsv').addEventListener('click', exportCsv);
            byId('loadMore').addEventListener('click', () => void loadMore());
        },
        async refresh() {
            // Keep rows the user paged in with Load more; the first page refreshes on its own.
            const keepPaged = trades.length > PAGE_SIZE;
            const [performance] = await Promise.all([
                getJson<PerformanceView>('/api/performance'),
                keepPaged ? Promise.resolve() : loadFirstPage(),
            ]);
            renderPerformance(performance);
        },
    };
}
