// F8-21 (MVP): saved backtest results from the database. Running a backtest from the
// browser needs a job queue in the backend and is left for later.
import type { Page } from '../main';
import { BacktestResultView, describeApiError, getJson } from '../api';
import { formatNumber, formatPct, formatTime, toneOf } from '../format';
import { addEmptyRow, addRow, byId, clear, mountTemplate, setBanner, setText } from '../ui';

const LIMIT = 100;

const TEMPLATE = `
  <section class="card">
    <div class="title-row"><h2>Saved backtest results</h2><span id="resultCount" class="badge neutral">0</span></div>
    <p class="muted">Results saved by /backtest and by the live qualification gate, newest first. Run a new backtest from Telegram.</p>
    <div class="symbol-row">
      <label for="strategyFilter" class="muted">Strategy</label>
      <input id="strategyFilter" type="text" maxlength="60" placeholder="All" class="keep-case" />
      <button id="applyStrategy" type="button">Apply</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Saved</th><th>Strategy</th><th>Symbol</th><th>TF</th><th>Period</th><th>Trades</th><th>Win rate</th><th>Return</th><th>Sharpe</th><th>Max DD</th></tr></thead>
        <tbody id="resultsBody"></tbody>
      </table>
    </div>
  </section>
`;

function day(value: string): string {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 10);
}

export function createPage(): Page {
    let strategy = '';

    function render(rows: BacktestResultView[]): void {
        const body = byId('resultsBody');
        clear(body);
        setText(byId('resultCount'), String(rows.length));
        if (!rows.length) {
            addEmptyRow(body, 10, strategy ? `No saved results for ${strategy}.` : 'No saved backtest results yet.');
            return;
        }
        for (const r of rows) {
            addRow(body, [
                formatTime(r.createdAt),
                r.strategy,
                r.symbol,
                r.timeframe,
                `${day(r.period.start)} → ${day(r.period.end)}`,
                String(r.totalTrades),
                formatPct(r.winRate, false, 1),
                { text: formatPct(r.roi, true), tone: toneOf(r.roi) },
                r.sharpe === null ? '—' : formatNumber(r.sharpe, 2),
                formatPct(r.maxDrawdown),
            ]);
        }
    }

    async function load(): Promise<void> {
        const q = new URLSearchParams({ limit: String(LIMIT) });
        if (strategy) q.set('strategy', strategy);
        render(await getJson<BacktestResultView[]>(`/api/backtest/results?${q.toString()}`));
    }

    return {
        title: 'Backtest',
        subtitle: 'Saved backtest results. Read only.',
        pollMs: 60_000,
        loadedText: 'Backtest results loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            const input = byId<HTMLInputElement>('strategyFilter');
            const apply = () => {
                strategy = input.value.trim();
                void load().catch((error) => setBanner(`Could not load results: ${describeApiError(error)}`, true));
            };
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') apply();
            });
            byId('applyStrategy').addEventListener('click', apply);
        },
        refresh: load,
    };
}
