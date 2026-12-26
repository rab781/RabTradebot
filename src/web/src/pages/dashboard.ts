// F8-16: main dashboard — balance, live strategy and qualification, open positions
// with live prices and a 48-hour price line, price alerts, recent closed trades.
import type { Page } from '../main';
import { addAlert, askForNotifications, describeAlert, listAlerts, notificationState, onAlertsChange, removeAlert } from '../alerts';
import { alertLimitError } from '../alertRules';
import { CandleCloseView, describeApiError, getJson, LiveStatusView, PortfolioView, PositionView, TradeView } from '../api';
import { formatDuration, formatFractionPct, formatMoney, formatNumber, formatPct, formatTime, normalizeSymbol, toneOf } from '../format';
import { priceSparkline } from '../chart';
import { addEmptyRow, addRow, byId, clear, fillList, mountTemplate, renderList, setBadge, setBanner, setText } from '../ui';
import { marketSocket } from '../ws';

const CANDLES_REFRESH_MS = 5 * 60_000;
const NOTIFICATION_TEXT = {
    on: 'Browser notifications are on.',
    ask: 'The browser asks for permission to notify you when you add the first alert.',
    blocked: 'Browser notifications are blocked for this site, so alerts only show on this page.',
    unavailable: 'This browser or address does not support notifications, so alerts only show on this page.',
};

const candlesUrl = (symbol: string) => `/api/market/candles?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=48`;

const TEMPLATE = `
  <section class="metrics">
    <article class="card metric"><span class="label">TOTAL BALANCE (USDT)</span><strong id="mBalance">—</strong><small class="muted" id="mBalanceSource">—</small></article>
    <article class="card metric"><span class="label">AVAILABLE (USDT)</span><strong id="mAvailable">—</strong><small class="muted">Free USDT on the exchange</small></article>
    <article class="card metric"><span class="label">UNREALIZED P&amp;L</span><strong id="mPnl">—</strong><small class="muted" id="mPrices">—</small></article>
    <article class="card metric"><span class="label">OPEN POSITIONS</span><strong id="mOpen">—</strong><small class="muted" id="mMargin">—</small></article>
  </section>

  <section class="columns">
    <article class="card">
      <div class="title-row"><h2>Live strategy</h2><span id="liveBadge" class="badge neutral">—</span></div>
      <dl id="liveList"></dl>
    </article>
    <article class="card">
      <div class="title-row"><h2>Qualification</h2><span id="qualBadge" class="badge neutral">—</span></div>
      <dl id="qualList"></dl>
      <ul id="qualFailures"></ul>
    </article>
  </section>

  <section class="card">
    <div class="title-row"><h2>Open positions</h2><span id="openCount" class="badge neutral">0</span></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Price</th><th>48 hours</th><th>Unrealized P&amp;L</th><th>Stop</th><th>Target</th><th>Opened</th><th>Action</th></tr></thead>
        <tbody id="positionsBody"></tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <div class="title-row"><h2>Price alerts</h2><span id="alertCount" class="badge neutral">0</span></div>
    <p class="muted">Checked only while the dashboard is open in a browser tab. Saved in this browser; an alert never places an order. <span id="alertNotify"></span></p>
    <div class="symbol-row filter-row">
      <label class="muted">Symbol <input id="alertSymbol" type="text" maxlength="20" value="BTCUSDT" /></label>
      <label class="muted">When price <select id="alertDirection"><option value="above">Rises to</option><option value="below">Falls to</option></select></label>
      <label class="muted">Price (USDT) <input id="alertPrice" type="number" min="0" step="any" /></label>
      <button id="alertAdd" type="button">Add alert</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Alert</th><th>Created</th><th>Status</th><th>Reached</th><th>Price then</th><th>Action</th></tr></thead>
        <tbody id="alertsBody"></tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <div class="title-row"><h2>Recent trades</h2><span id="recentCount" class="badge neutral">0</span></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Closed</th><th>Symbol</th><th>Entry</th><th>Exit</th><th>P&amp;L</th><th>P&amp;L %</th><th>Held</th><th>Strategy</th></tr></thead>
        <tbody id="recentBody"></tbody>
      </table>
    </div>
  </section>
`;

function signedClass(node: HTMLElement, value: number | null): void {
    const tone = toneOf(value);
    node.classList.toggle('value-good', tone === 'good');
    node.classList.toggle('value-bad', tone === 'bad');
}

export function createPage(): Page {
    let positions: PositionView[] = [];
    const livePrices = new Map<string, number>();
    const candles = new Map<string, { closes: number[]; at: number }>();
    let telegramBot: string | null = null;
    /** Trades whose rows are on the page now, in order. */
    let renderedRows = '';
    let socketState: 'connecting' | 'live' | 'offline' = 'offline';

    function renderPriceSource(): void {
        const node = document.getElementById('mPrices');
        if (!node) return;
        node.textContent = positions.length === 0 ? 'No open positions to price' : `Live prices: ${socketState}`;
    }
    const offs: Array<() => void> = [];

    /** Opens the bot with a confirm question; the page itself never places an order. */
    function closeLink(p: PositionView): HTMLElement {
        if (!telegramBot || !/^\w{5,32}$/.test(telegramBot)) {
            const text = document.createElement('span');
            text.textContent = 'Send /livetrade close';
            return text;
        }
        const link = document.createElement('a');
        link.className = 'button-link';
        link.href = `https://t.me/${telegramBot}?start=close_${encodeURIComponent(p.symbol)}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Close in Telegram';
        link.setAttribute('aria-label', `Close ${p.symbol} in Telegram`);
        return link;
    }

    function renderPositions(): void {
        const table = byId('positionsBody');
        const body = document.createElement('tbody');
        setText(byId('openCount'), String(positions.length));
        if (!positions.length) {
            addEmptyRow(body, 11, 'No open live positions.');
        }
        let total = 0;
        let known = true;
        for (const p of positions) {
            const price = livePrices.get(p.symbol) ?? p.currentPrice;
            const pnl = price === null ? null : (p.side.toUpperCase() === 'SHORT' ? p.entryPrice - price : price - p.entryPrice) * p.quantity;
            if (pnl === null) known = false;
            else total += pnl;
            addRow(body, [
                p.symbol,
                p.side,
                formatNumber(p.quantity),
                formatNumber(p.entryPrice),
                formatNumber(price),
                '—',
                { text: formatMoney(pnl, true), tone: toneOf(pnl) },
                formatNumber(p.stopLoss),
                p.takeProfit ? formatNumber(p.takeProfit) : 'Strategy exit',
                formatTime(p.entryTime),
                '',
            ]);
            const closes = candles.get(p.symbol)?.closes ?? [];
            const chart = priceSparkline(p.symbol, price === null ? closes : [...closes, price], p.entryPrice);
            if (chart && closes.length) body.lastElementChild!.children[5].replaceChildren(chart);
            body.lastElementChild!.lastElementChild!.replaceChildren(closeLink(p));
        }
        // Prices arrive every second. Keep the Close cell in place when the rows are the
        // same, or a click or keyboard focus on it would be lost.
        const rows = `${telegramBot}|${positions.map((p) => p.id).join()}`;
        if (positions.length && rows === renderedRows && table.children.length === body.children.length) {
            [...body.children].forEach((row, i) => {
                const current = table.children[i];
                [...row.children].slice(0, -1).forEach((cell, c) => current.children[c].replaceWith(cell));
            });
        } else {
            table.replaceChildren(...body.children);
        }
        renderedRows = rows;
        const pnlNode = byId('mPnl');
        const value = positions.length === 0 ? 0 : known ? total : null;
        pnlNode.textContent = formatMoney(value, true);
        signedClass(pnlNode, value);
    }

    /** Loads the price lines on their own: a failure leaves a dash and does not fail the page. */
    async function loadCandles(): Promise<void> {
        const due = [...new Set(positions.map((p) => p.symbol))].filter((s) => Date.now() - (candles.get(s)?.at ?? 0) > CANDLES_REFRESH_MS);
        if (!due.length) return;
        await Promise.all(
            due.map(async (symbol) => {
                const previous = candles.get(symbol)?.closes ?? [];
                candles.set(symbol, { closes: previous, at: Date.now() });
                try {
                    const rows = await getJson<CandleCloseView[]>(candlesUrl(symbol));
                    candles.set(symbol, { closes: rows.map((r) => r.close), at: Date.now() });
                } catch {
                    // Keep the previous line; the next round after CANDLES_REFRESH_MS tries again.
                }
            })
        );
        if (document.getElementById('positionsBody')) renderPositions();
    }

    function renderAlerts(): void {
        const alerts = listAlerts();
        const body = byId('alertsBody');
        clear(body);
        setText(byId('alertCount'), `${alerts.filter((a) => a.triggeredAt === null).length} WAITING`);
        setText(byId('alertNotify'), NOTIFICATION_TEXT[notificationState()]);
        if (!alerts.length) {
            addEmptyRow(body, 6, 'No price alerts yet.');
            return;
        }
        for (const a of [...alerts].reverse()) {
            addRow(body, [
                describeAlert(a),
                formatTime(a.createdAt),
                a.triggeredAt ? { text: 'REACHED', tone: 'good' } : { text: 'WAITING', tone: 'neutral' },
                formatTime(a.triggeredAt),
                formatNumber(a.triggeredPrice),
                '',
            ]);
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Remove';
            button.setAttribute('aria-label', `Remove alert: ${describeAlert(a)}`);
            button.addEventListener('click', () => removeAlert(a.id));
            body.lastElementChild!.lastElementChild!.replaceChildren(button);
        }
    }

    async function submitAlert(): Promise<void> {
        const symbol = normalizeSymbol(byId<HTMLInputElement>('alertSymbol').value);
        const priceInput = byId<HTMLInputElement>('alertPrice');
        const price = Number(priceInput.value);
        const direction = byId<HTMLSelectElement>('alertDirection').value === 'below' ? 'below' : 'above';
        if (!symbol) {
            setBanner('Symbol must be 5-20 letters or digits, for example BTCUSDT.', true);
            return;
        }
        if (!Number.isFinite(price) || price <= 0) {
            setBanner('Enter an alert price above zero.', true);
            return;
        }
        const limit = alertLimitError(listAlerts(), symbol);
        if (limit) {
            setBanner(limit, true);
            return;
        }
        const button = byId<HTMLButtonElement>('alertAdd');
        button.disabled = true;
        try {
            await askForNotifications();
            // A symbol Binance does not know would wait forever, so look it up first.
            await getJson<CandleCloseView[]>(candlesUrl(symbol));
            const error = addAlert(symbol, direction, price);
            setBanner(error ?? `Alert added: ${describeAlert({ symbol, direction, price })}.`, error !== null);
            if (!error && priceInput.isConnected) priceInput.value = '';
        } catch (error) {
            setBanner(`Could not add the alert: ${describeApiError(error)}`, true);
        } finally {
            button.disabled = false;
        }
    }

    function renderPortfolio(view: PortfolioView): void {
        positions = view.openPositions;
        setText(byId('mBalance'), formatMoney(view.totalBalance));
        setText(byId('mAvailable'), formatMoney(view.availableBalance));
        setText(
            byId('mBalanceSource'),
            view.balanceSource === 'binance' ? 'From the Binance account' : 'Balance unavailable (Binance not reachable)'
        );
        setText(byId('mOpen'), String(positions.length));
        setText(byId('mMargin'), `Capital in positions: ${formatMoney(view.marginUsed)} USDT`);
        renderPositions();
        marketSocket.watch('positions', positions.map((p) => p.symbol));
        renderPriceSource();
        void loadCandles();
    }

    function renderLive(view: LiveStatusView): void {
        const halted = view.halt !== null;
        setBadge(
            byId('liveBadge'),
            halted ? 'HALTED' : view.session.active ? 'ACTIVE' : 'IDLE',
            halted ? 'bad' : view.session.active ? 'good' : 'neutral'
        );
        fillList(byId('liveList'), [
            ['Strategy', `${view.strategy.name} (${view.strategy.timeframe})`],
            ['Exit', view.strategy.exitPolicy],
            ['Session', view.session.active ? `${view.session.symbol}` : 'Not running'],
            ['Running for', view.session.startedAt ? formatDuration(Date.now() - Date.parse(view.session.startedAt)) : '—'],
            ['Daily loss limit', formatFractionPct(view.limits.maxDailyLossPct)],
            ['Drawdown breaker', formatFractionPct(view.limits.maxDrawdownPct)],
            [
                'Halt',
                view.halt
                    ? { text: `${view.halt.reason.toUpperCase()}${view.halt.until ? ` UNTIL ${formatTime(view.halt.until)}` : ''}`, tone: 'bad' }
                    : { text: 'NONE', tone: 'good' },
            ],
        ]);

        const q = view.qualification;
        const qBadge = byId('qualBadge');
        if (!q) {
            setBadge(qBadge, 'NOT CHECKED', 'neutral');
            fillList(byId('qualList'), [['Status', view.session.active ? 'No recent result' : 'Starts with /livetrade start']]);
            renderList(byId('qualFailures'), [], 'The backtest gate runs when a live session starts and every 24 hours after.');
            return;
        }
        const label = q.bypassed ? 'BYPASSED' : q.qualified ? 'PASSED' : 'FAILED';
        setBadge(qBadge, label, q.bypassed ? 'warn' : q.qualified ? 'good' : 'bad');
        const m = q.metrics;
        fillList(byId('qualList'), [
            ['Symbol', q.symbol],
            ['Backtest window', `${q.lookbackDays} days`],
            ['Profit factor', m ? formatNumber(m.profitFactor, 2) : '—'],
            ['Trades', m ? String(m.trades) : '—'],
            ['Max drawdown', m ? formatPct(m.maxDrawdownPct) : '—'],
            ['Net result', m ? formatPct(m.profitPct, true) : '—'],
            ['Win rate', m ? formatPct(m.winRatePct, false, 1) : '—'],
            ['Checked', formatTime(q.checkedAt)],
        ]);
        renderList(byId('qualFailures'), q.failures, 'All thresholds met.');
    }

    function renderRecent(trades: TradeView[]): void {
        const body = byId('recentBody');
        clear(body);
        setText(byId('recentCount'), String(trades.length));
        if (!trades.length) {
            addEmptyRow(body, 8, 'No closed trades yet.');
            return;
        }
        for (const t of trades) {
            addRow(body, [
                formatTime(t.exitTime),
                t.symbol,
                formatNumber(t.entryPrice),
                formatNumber(t.exitPrice),
                { text: formatMoney(t.profit, true), tone: toneOf(t.profit) },
                formatPct(t.profitPct, true),
                formatDuration(t.duration),
                t.strategyName ?? '—',
            ]);
        }
    }

    return {
        title: 'Dashboard',
        subtitle: 'Balance, live strategy and open positions. Read only: trading is controlled from Telegram.',
        pollMs: 10_000,
        loadedText: 'Dashboard loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            offs.push(
                marketSocket.onTicker((msg) => {
                    livePrices.set(msg.symbol, msg.price);
                    if (positions.some((p) => p.symbol === msg.symbol)) renderPositions();
                }),
                onAlertsChange(renderAlerts),
                marketSocket.onState((state) => {
                    socketState = state;
                    renderPriceSource();
                })
            );
            renderAlerts();
            const symbolInput = byId<HTMLInputElement>('alertSymbol');
            symbolInput.addEventListener('input', () => (symbolInput.value = symbolInput.value.toUpperCase()));
            for (const id of ['alertSymbol', 'alertPrice']) {
                byId(id).addEventListener('keydown', (e) => {
                    if ((e as KeyboardEvent).key === 'Enter' && !byId<HTMLButtonElement>('alertAdd').disabled) void submitAlert();
                });
            }
            byId('alertAdd').addEventListener('click', () => void submitAlert());
        },
        async refresh() {
            const [portfolio, live, recent] = await Promise.all([
                getJson<PortfolioView>('/api/portfolio'),
                getJson<LiveStatusView>('/api/live/status'),
                getJson<TradeView[]>('/api/trades?status=closed&limit=10'),
            ]);
            telegramBot = live.telegramBot ?? null;
            renderPortfolio(portfolio);
            renderLive(live);
            renderRecent(recent);
        },
        unmount() {
            offs.forEach((off) => off());
            marketSocket.watch('positions', []);
        },
    };
}
