// F8-21/F8-22: run a backtest of the live strategy from the browser (queued on the
// bot, polled for status) and list the saved results from the database.
import type { Page } from '../main';
import { BacktestJobView, BacktestResultView, describeApiError, getJson, postJson } from '../api';
import { formatMoney, formatNumber, formatPct, formatTime, monthlyOutcomes, normalizeSymbol, sortBy, toneOf } from '../format';
import { equityChartMarkup, outcomeChartMarkup, renderEquityChart, renderOutcomeChart } from '../chart';
import { addEmptyRow, addRow, byId, clear, fillList, mountTemplate, setBadge, setBanner, setText, Tone } from '../ui';

const LIMIT = 100;
const JOB_POLL_MS = 3000;
const MIN_DAYS = 7;
const MAX_DAYS = 1460;

/** Columns of the saved results table, in order, with the value each one sorts by. */
const COLUMNS: Array<{ label: string; value: (r: BacktestResultView) => string | number | null }> = [
    { label: 'Saved', value: (r) => r.createdAt },
    { label: 'Strategy', value: (r) => r.strategy },
    { label: 'Symbol', value: (r) => r.symbol },
    { label: 'TF', value: (r) => r.timeframe },
    { label: 'Period', value: (r) => new Date(r.period.end).getTime() - new Date(r.period.start).getTime() },
    { label: 'Trades', value: (r) => r.totalTrades },
    { label: 'Win rate', value: (r) => r.winRate },
    { label: 'Return', value: (r) => r.roi },
    { label: 'Sharpe', value: (r) => r.sharpe },
    { label: 'Max DD', value: (r) => r.maxDrawdown },
];

const PHASE_LABEL: Record<BacktestJobView['phase'], [string, Tone]> = {
    queued: ['QUEUED', 'neutral'],
    downloading: ['DOWNLOADING', 'warn'],
    backtesting: ['RUNNING', 'warn'],
    saving: ['SAVING', 'warn'],
    done: ['DONE', 'good'],
    failed: ['FAILED', 'bad'],
};

const PHASE_TEXT: Record<BacktestJobView['phase'], string> = {
    queued: 'Waiting for the backtest ahead of it',
    downloading: 'Downloading candles',
    backtesting: 'Running the backtest',
    saving: 'Saving the result',
    done: 'Finished and saved',
    failed: 'Failed',
};

const TEMPLATE = `
  <section class="card">
    <div class="title-row"><h2>Run backtest</h2><span id="jobBadge" class="badge neutral">IDLE</span></div>
    <p class="muted" id="runNote">Backtests the live strategy, long only, with a fixed 100 USDT stake of 1000, the same as /backtest in Telegram. One runs at a time.</p>
    <div class="symbol-row">
      <label for="runSymbol" class="muted">Symbol</label>
      <input id="runSymbol" type="text" maxlength="20" value="BTCUSDT" />
      <label for="runDays" class="muted">Days</label>
      <input id="runDays" type="number" min="${MIN_DAYS}" max="${MAX_DAYS}" step="1" value="365" />
      <button id="runButton" type="button">Run</button>
    </div>
    <dl id="jobList"></dl>
    <div id="jobChart" class="job-chart" hidden>${equityChartMarkup('jobEquity', 'Cumulative profit over the closed trades of this backtest')}
      <div id="jobOutcomes">
        <p class="muted card-note">Trades closed per month (UTC): wins above the line, losses below.</p>
        ${outcomeChartMarkup('jobBars', 'Winning and losing trades per month in this backtest')}
      </div>
    </div>
  </section>

  <section class="card">
    <div class="title-row"><h2>Saved backtest results</h2><span id="resultCount" class="badge neutral">0</span></div>
    <p class="muted">Results saved by /backtest and by the live qualification gate, the latest ${LIMIT}. Select a column to sort; Period sorts by length.</p>
    <div class="symbol-row">
      <label for="strategyFilter" class="muted">Strategy</label>
      <input id="strategyFilter" type="text" maxlength="60" placeholder="All" class="keep-case" />
      <button id="applyStrategy" type="button">Apply</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr id="resultsHead">${COLUMNS.map((c, i) => `<th><button type="button" class="sort-button" data-column="${i}">${c.label}</button></th>`).join('')}</tr></thead>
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
    let results: BacktestResultView[] = [];
    let sortColumn = 0;
    let sortDescending = true;
    let jobId: string | null = null;
    let jobTimer: number | null = null;

    function stopPolling(): void {
        if (jobTimer !== null) window.clearInterval(jobTimer);
        jobTimer = null;
    }

    function renderJob(job: BacktestJobView): void {
        const [label, tone] = PHASE_LABEL[job.phase];
        setBadge(byId('jobBadge'), label, tone);
        const active = job.phase !== 'done' && job.phase !== 'failed';
        byId<HTMLButtonElement>('runButton').disabled = active;

        const rows: Array<[string, string | { text: string; tone: Tone }]> = [
            ['Backtest', `${job.symbol}, last ${job.days} days`],
            ['Status', job.phase === 'queued' && job.position > 0 ? `${PHASE_TEXT.queued} (${job.position} ahead)` : PHASE_TEXT[job.phase]],
            ['Started', formatTime(job.startedAt)],
        ];
        if (job.error) rows.push(['Error', { text: job.error, tone: 'bad' }]);
        const r = job.summary;
        if (r) {
            rows.push(
                ['Strategy', `${r.strategy} (${r.timeframe})`],
                ['Trades', String(r.totalTrades)],
                ['Net result', { text: `${formatMoney(r.totalProfit, true)} USDT (${formatPct(r.totalProfitPct, true)})`, tone: toneOf(r.totalProfit) }],
                ['Profit factor', r.profitFactor === null ? '—' : formatNumber(r.profitFactor, 2)],
                ['Win rate', formatPct(r.winRate, false, 1)],
                ['Max drawdown', formatPct(r.maxDrawdownPct)],
                ['Final balance', `${formatMoney(r.finalBalance)} of ${formatMoney(r.startingBalance)} USDT`]
            );
        }
        if (job.finishedAt) rows.push(['Finished', formatTime(job.finishedAt)]);
        fillList(byId('jobList'), rows);

        byId('jobChart').hidden = !r;
        if (r) {
            // The API sends the balance after each trade; the chart shows profit from zero, like Portfolio.
            const curve = r.equityCurve.map((p) => ({ time: p.time, equity: p.equity - r.startingBalance }));
            renderEquityChart('jobEquity', curve, 'No closed trades in this backtest.');
            byId('jobOutcomes').hidden = !curve.length;
            renderOutcomeChart('jobBars', monthlyOutcomes(curve));
        }
    }

    async function pollJob(): Promise<void> {
        if (!jobId) return;
        try {
            const job = await getJson<BacktestJobView>(`/api/backtest/status?jobId=${encodeURIComponent(jobId)}`);
            renderJob(job);
            if (job.phase === 'done' || job.phase === 'failed') {
                stopPolling();
                if (job.phase === 'done') await load();
                setBanner(
                    job.phase === 'done' ? `Backtest of ${job.symbol} finished and saved.` : `Backtest of ${job.symbol} failed: ${job.error}`,
                    job.phase === 'failed'
                );
            }
        } catch (error) {
            stopPolling();
            byId<HTMLButtonElement>('runButton').disabled = false;
            setBanner(`Could not read backtest status: ${describeApiError(error)}`, true);
        }
    }

    async function run(): Promise<void> {
        const symbol = normalizeSymbol(byId<HTMLInputElement>('runSymbol').value);
        const days = Number(byId<HTMLInputElement>('runDays').value);
        if (!symbol) {
            setBanner('Symbol must be 5-20 letters or digits, for example BTCUSDT.', true);
            return;
        }
        if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
            setBanner(`Days must be a whole number from ${MIN_DAYS} to ${MAX_DAYS}.`, true);
            return;
        }
        const button = byId<HTMLButtonElement>('runButton');
        button.disabled = true;
        try {
            const job = await postJson<BacktestJobView>('/api/backtest/run', { symbol, days });
            jobId = job.id;
            renderJob(job);
            setBanner(`Backtest of ${symbol} over ${days} days started.`, false);
            stopPolling();
            jobTimer = window.setInterval(() => void pollJob(), JOB_POLL_MS);
        } catch (error) {
            button.disabled = false;
            setBanner(`Could not start the backtest: ${describeApiError(error)}`, true);
        }
    }

    function sortByColumn(column: number): void {
        // A new column starts with the largest or latest first; selecting it again reverses it.
        sortDescending = column === sortColumn ? !sortDescending : true;
        sortColumn = column;
        render();
    }

    function render(): void {
        const rows = sortBy(results, COLUMNS[sortColumn].value, sortDescending);
        [...byId('resultsHead').children].forEach((th, i) => {
            if (i === sortColumn) th.setAttribute('aria-sort', sortDescending ? 'descending' : 'ascending');
            else th.removeAttribute('aria-sort');
        });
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
        results = await getJson<BacktestResultView[]>(`/api/backtest/results?${q.toString()}`);
        render();
    }

    return {
        title: 'Backtest',
        subtitle: 'Run a backtest of the live strategy and compare saved results. No orders are placed.',
        pollMs: 60_000,
        loadedText: 'Backtest results loaded.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            fillList(byId('jobList'), [['Status', 'No backtest started from this page yet']]);
            const symbolInput = byId<HTMLInputElement>('runSymbol');
            symbolInput.addEventListener('input', () => (symbolInput.value = symbolInput.value.toUpperCase()));
            for (const id of ['runSymbol', 'runDays']) {
                byId(id).addEventListener('keydown', (e) => {
                    if ((e as KeyboardEvent).key === 'Enter') void run();
                });
            }
            byId('runButton').addEventListener('click', () => void run());
            const input = byId<HTMLInputElement>('strategyFilter');
            const apply = () => {
                strategy = input.value.trim();
                void load().catch((error) => setBanner(`Could not load results: ${describeApiError(error)}`, true));
            };
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') apply();
            });
            byId('applyStrategy').addEventListener('click', apply);
            for (const button of byId('resultsHead').querySelectorAll('button')) {
                button.addEventListener('click', () => sortByColumn(Number(button.dataset.column)));
            }
        },
        refresh: load,
        unmount: stopPolling,
    };
}
