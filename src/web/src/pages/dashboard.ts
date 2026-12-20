// F8-16: main dashboard — balance, live strategy and qualification, open positions
// with live prices, recent closed trades.
import type { Page } from '../main';
import { getJson, LiveStatusView, PortfolioView, PositionView, TradeView } from '../api';
import { formatDuration, formatFractionPct, formatMoney, formatNumber, formatPct, formatTime, toneOf } from '../format';
import { addEmptyRow, addRow, byId, clear, fillList, mountTemplate, renderList, setBadge, setText } from '../ui';
import { marketSocket } from '../ws';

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
        <thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Entry</th><th>Price</th><th>Unrealized P&amp;L</th><th>Stop</th><th>Target</th><th>Opened</th></tr></thead>
        <tbody id="positionsBody"></tbody>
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
    let socketState: 'connecting' | 'live' | 'offline' = 'offline';

    function renderPriceSource(): void {
        const node = document.getElementById('mPrices');
        if (!node) return;
        node.textContent = positions.length === 0 ? 'No open positions to price' : `Live prices: ${socketState}`;
    }
    const offs: Array<() => void> = [];

    function renderPositions(): void {
        const body = byId('positionsBody');
        clear(body);
        setText(byId('openCount'), String(positions.length));
        if (!positions.length) {
            addEmptyRow(body, 9, 'No open live positions.');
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
                { text: formatMoney(pnl, true), tone: toneOf(pnl) },
                formatNumber(p.stopLoss),
                p.takeProfit ? formatNumber(p.takeProfit) : 'Strategy exit',
                formatTime(p.entryTime),
            ]);
        }
        const pnlNode = byId('mPnl');
        const value = positions.length === 0 ? 0 : known ? total : null;
        pnlNode.textContent = formatMoney(value, true);
        signedClass(pnlNode, value);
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
        marketSocket.watch(positions.map((p) => p.symbol));
        renderPriceSource();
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
                    renderPositions();
                }),
                marketSocket.onState((state) => {
                    socketState = state;
                    renderPriceSource();
                })
            );
        },
        async refresh() {
            const [portfolio, live, recent] = await Promise.all([
                getJson<PortfolioView>('/api/portfolio'),
                getJson<LiveStatusView>('/api/live/status'),
                getJson<TradeView[]>('/api/trades?status=closed&limit=10'),
            ]);
            renderPortfolio(portfolio);
            renderLive(live);
            renderRecent(recent);
        },
        unmount() {
            offs.forEach((off) => off());
            marketSocket.watch([]);
        },
    };
}
