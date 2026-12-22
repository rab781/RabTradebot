// F8-23/F8-24: performance from closed trades, equity curve, trade history with a
// symbol, date and result filter, CSV export, and a print layout for PDF.
import type { Page } from '../main';
import { describeApiError, getJson, PerformanceView, TradeView } from '../api';
import {
    formatDuration,
    formatFractionPct,
    formatMoney,
    formatNumber,
    formatPct,
    formatTime,
    localDayIso,
    monthlyGrid,
    normalizeSymbol,
    toCsv,
    toneOf,
} from '../format';
import { equityChartMarkup, renderEquityChart } from '../chart';
import { addEmptyRow, addRow, byId, clear, fillList, mountTemplate, setBanner, setText } from '../ui';

const PAGE_SIZE = 50;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const TEMPLATE = `
  <section class="metrics">
    <article class="card metric"><span class="label">TOTAL RETURN (USDT)</span><strong id="mReturn">—</strong><small class="muted" id="mClosed">—</small></article>
    <article class="card metric"><span class="label">WIN RATE</span><strong id="mWin">—</strong><small class="muted">Closed trades with profit</small></article>
    <article class="card metric"><span class="label">PROFIT FACTOR</span><strong id="mPf">—</strong><small class="muted">Gross profit / gross loss</small></article>
    <article class="card metric"><span class="label">MAX DRAWDOWN</span><strong id="mDd">—</strong><small class="muted" id="mDdPct">—</small></article>
  </section>

  <section class="card">
    <div class="title-row"><h2>Equity curve</h2><span class="badge neutral">CLOSED TRADES</span></div>
    ${equityChartMarkup('equityChart', 'Cumulative profit over closed trades')}
  </section>

  <section class="card">
    <h2>Risk-adjusted return</h2>
    <dl id="riskList"></dl>
    <p class="muted card-note">Sortino needs a losing trade. Calmar needs a drawdown and at least 30 days of history.</p>
  </section>

  <section class="card">
    <div class="title-row"><h2>Monthly returns</h2><span class="badge neutral">USDT</span></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Year</th>${MONTHS.map((m) => `<th>${m}</th>`).join('')}<th>Total</th></tr></thead>
        <tbody id="monthsBody"></tbody>
      </table>
    </div>
    <p class="muted card-note">Profit of closed trades by the month they closed, in UTC.</p>
  </section>

  <section class="card">
    <div class="title-row"><h2>Trade history</h2><span id="historyCount" class="badge neutral">0</span></div>
    <div class="symbol-row filter-row">
      <label class="muted">Symbol <input id="symbolFilter" type="text" maxlength="20" placeholder="All" /></label>
      <label class="muted">Closed from <input id="fromFilter" type="date" /></label>
      <label class="muted">to <input id="toFilter" type="date" /></label>
      <label class="muted">Result <select id="resultFilter"><option value="">All</option><option value="win">Winning</option><option value="loss">Losing</option></select></label>
      <button id="applyFilter" type="button">Apply</button>
      <button id="exportCsv" type="button">Export CSV</button>
      <button id="exportPdf" type="button">Export PDF</button>
    </div>
    <p class="muted" id="filterNote"></p>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>P&amp;L %</th><th>Held</th><th>Strategy</th></tr></thead>
        <tbody id="historyBody"></tbody>
      </table>
    </div>
    <button id="loadMore" class="load-more" type="button" hidden>Load more</button>
  </section>
`;

interface Filters {
    symbol: string | null;
    from: string | null; // ISO, inclusive
    to: string | null; // ISO, exclusive
    result: string;
}

const NO_FILTER_NOTE = 'The filters apply to this table only, not to the figures above.';

function tradesUrl({ symbol, from, to, result }: Filters, offset: number): string {
    const q = new URLSearchParams({ status: 'closed', limit: String(PAGE_SIZE), offset: String(offset) });
    if (symbol) q.set('symbol', symbol);
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    if (result) q.set('result', result);
    return `/api/trades?${q.toString()}`;
}

export function createPage(): Page {
    let filters: Filters = { symbol: null, from: null, to: null, result: '' };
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
        setText(byId('mDd'), formatMoney(p.maxDrawdown));
        // The percentage is of accumulated profit, not of the account: the API does not know the starting capital.
        setText(byId('mDdPct'), p.maxDrawdownPct === null ? 'USDT, closed trades' : `USDT, ${formatPct(p.maxDrawdownPct)} of peak profit`);

        fillList(byId('riskList'), [
            ['Sharpe, per trade', p.sharpeRatio === null ? '—' : formatNumber(p.sharpeRatio, 2)],
            ['Sortino, per trade', p.sortinoRatio === null ? '—' : formatNumber(p.sortinoRatio, 2)],
            ['Calmar, annualized', p.calmarRatio === null ? '—' : formatNumber(p.calmarRatio, 2)],
        ]);
        renderEquityChart('equityChart', p.equityCurve, 'No closed trades yet.');
        renderMonths(p);
    }

    function renderMonths(p: PerformanceView): void {
        const body = byId('monthsBody');
        clear(body);
        const grid = monthlyGrid(p.monthlyReturns);
        if (!grid.years.length) {
            addEmptyRow(body, 14, 'No closed trades yet.');
            return;
        }
        for (const y of grid.years) {
            addRow(body, [y.year, ...y.months.map((v) => (v === null ? '—' : formatMoney(v, true))), formatMoney(y.total, true)]);
            const cells = body.lastElementChild!.children;
            y.months.forEach((v, i) => {
                if (!v) return;
                const cell = cells[i + 1] as HTMLElement;
                cell.className = v > 0 ? 'heat-good' : 'heat-bad';
                cell.style.setProperty('--heat', `${Math.round(10 + 35 * (Math.abs(v) / grid.maxAbs))}%`);
            });
        }
    }

    function renderTrades(): void {
        const body = byId('historyBody');
        clear(body);
        setText(byId('historyCount'), `${trades.length}${hasMore ? '+' : ''}`);
        byId('loadMore').hidden = !hasMore;
        if (!trades.length) {
            addEmptyRow(body, 10, filters.symbol || filters.from || filters.to || filters.result ? 'No closed trades match the filters.' : 'No closed trades yet.');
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
        const page = await getJson<TradeView[]>(tradesUrl(filters, 0));
        trades = page;
        hasMore = page.length === PAGE_SIZE;
        renderTrades();
    }

    async function loadMore(): Promise<void> {
        const button = byId<HTMLButtonElement>('loadMore');
        button.disabled = true;
        try {
            const page = await getJson<TradeView[]>(tradesUrl(filters, trades.length));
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
        const fromDay = byId<HTMLInputElement>('fromFilter').value;
        const toDay = byId<HTMLInputElement>('toFilter').value;
        if (fromDay && toDay && fromDay > toDay) {
            setBanner('The start date must not be after the end date.', true);
            return;
        }
        filters = {
            symbol: raw ? normalizeSymbol(raw) : null,
            from: localDayIso(fromDay),
            to: localDayIso(toDay, 1), // the end day is included
            result: byId<HTMLSelectElement>('resultFilter').value,
        };
        // Stated in words because the PDF leaves the filter fields out.
        const active = [
            filters.symbol,
            fromDay && `closed from ${fromDay}`,
            toDay && `closed up to ${toDay}`,
            filters.result && (filters.result === 'win' ? 'winning trades' : 'losing trades'),
        ].filter(Boolean);
        setText(byId('filterNote'), active.length ? `Filtered: ${active.join(', ')}. The figures above cover all closed trades.` : NO_FILTER_NOTE);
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
        a.download = `rabtradebot-trades${filters.symbol ? `-${filters.symbol}` : ''}-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    }

    return {
        title: 'Portfolio',
        subtitle: 'Performance of closed live trades. The CSV and PDF exports hold the rows loaded below.',
        pollMs: 30_000,
        loadedText: 'Portfolio loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            setText(byId('filterNote'), NO_FILTER_NOTE);
            const input = byId<HTMLInputElement>('symbolFilter');
            input.addEventListener('input', () => (input.value = input.value.toUpperCase()));
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') applyFilter();
            });
            byId('applyFilter').addEventListener('click', applyFilter);
            byId('exportCsv').addEventListener('click', exportCsv);
            // The browser's print dialog saves as PDF; app.css has the print layout.
            byId('exportPdf').addEventListener('click', () => window.print());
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
