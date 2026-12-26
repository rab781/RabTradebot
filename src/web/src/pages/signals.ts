// F8-19: news sentiment, accuracy of the ML predictions, and recent analysis signals.
// All of it is read from what the bot already stored. The agent card waits for Fase 7.
import type { Page } from '../main';
import { describeApiError, getJson, MlView, SentimentView, SignalView } from '../api';
import { renderGauge } from '../chart';
import { formatFractionPct, formatNumber, formatTime, normalizeSymbol } from '../format';
import { addEmptyRow, addRow, byId, clear, fillList, mountTemplate, setBadge, setBanner, setText, Tone } from '../ui';

const DIRECTIONS = ['Up', 'Down', 'Neutral'];
const NEWS_TONE: Record<string, Tone> = { positive: 'good', negative: 'bad', neutral: 'neutral' };

const TEMPLATE = `
  <section class="columns">
    <article class="card">
      <div class="title-row"><h2>News sentiment</h2><span id="newsBadge" class="badge neutral">—</span></div>
      <div class="symbol-row">
        <input id="newsSymbol" type="text" maxlength="20" value="BTCUSDT" aria-label="Symbol" />
        <button id="newsLoad" type="button">Show</button>
      </div>
      <svg id="newsGauge" class="gauge" viewBox="0 0 100 100" role="img" aria-label="No sentiment score"></svg>
      <dl id="newsList"></dl>
      <p class="muted card-note">Share of positive minus negative articles, weighted by source: -1 is all negative, +1 is all positive. News is collected by /news and /analyze in Telegram and by the live entry check.</p>
    </article>
    <article class="card">
      <div class="title-row"><h2>ML model</h2><span id="mlBadge" class="badge neutral">—</span></div>
      <dl id="mlList"></dl>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Predicted</th>${DIRECTIONS.map((d) => `<th>Went ${d.toLowerCase()}</th>`).join('')}</tr></thead>
          <tbody id="mlBody"></tbody>
        </table>
      </div>
      <p class="muted card-note">Counts predictions made with /mlpredict, after the bot has checked them against the real price.</p>
    </article>
  </section>

  <section class="card">
    <div class="title-row"><h2>Latest articles</h2><span id="articleCount" class="badge neutral">0</span></div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Published</th><th>Source</th><th>Title</th><th>Sentiment</th></tr></thead>
        <tbody id="articlesBody"></tbody>
      </table>
    </div>
  </section>

  <section class="card">
    <div class="title-row"><h2>Recent signals</h2><span id="signalCount" class="badge neutral">0</span></div>
    <p class="muted">Signals from /analyze and /signals in Telegram, newest first. They are kept in memory and reset when the bot restarts. Live entries come from the live strategy, not from this list.</p>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Time</th><th>Symbol</th><th>Action</th><th>Price</th><th>Confidence</th></tr></thead>
        <tbody id="signalsBody"></tbody>
      </table>
    </div>
  </section>
`;

function actionTone(action: string): Tone {
    const a = action.toUpperCase();
    return a === 'BUY' ? 'good' : a === 'SELL' ? 'bad' : 'neutral';
}

function renderNews(view: SentimentView): void {
    const { score } = view;
    renderGauge('newsGauge', score);
    setBadge(
        byId('newsBadge'),
        score === null ? 'NO DATA' : score > 0 ? 'POSITIVE' : score < 0 ? 'NEGATIVE' : 'NEUTRAL',
        score === null || score === 0 ? 'neutral' : score > 0 ? 'good' : 'bad'
    );
    fillList(byId('newsList'), [
        ['Symbol', view.symbol],
        ['Positive', String(view.positive)],
        ['Negative', String(view.negative)],
        ['Neutral', String(view.neutral)],
        ['Collected', view.fetchedAt ? formatTime(view.fetchedAt) : 'Never'],
    ]);
    const body = byId('articlesBody');
    clear(body);
    setText(byId('articleCount'), String(view.articles.length));
    if (!view.articles.length) addEmptyRow(body, 4, `No news stored for ${view.symbol}. Send /news ${view.symbol} in Telegram.`);
    for (const a of view.articles) {
        addRow(body, [formatTime(a.publishedAt), a.source, a.title, { text: a.sentiment.toUpperCase(), tone: NEWS_TONE[a.sentiment] }]);
    }
}

function renderMl(view: MlView): void {
    setBadge(byId('mlBadge'), view.checked ? `${view.checked} CHECKED` : 'NO DATA', 'neutral');
    fillList(byId('mlList'), [
        ['Accuracy', view.accuracy === null ? '—' : `${formatFractionPct(view.accuracy)} (${view.correct} of ${view.checked})`],
        ['Accuracy, last 20', view.recentAccuracy === null ? 'Needs 20 checked' : formatFractionPct(view.recentAccuracy)],
        ['Average confidence', formatFractionPct(view.avgConfidence)],
        ['Waiting for the outcome', String(view.pending)],
    ]);
    const body = byId('mlBody');
    clear(body);
    if (!view.checked) {
        addEmptyRow(body, 4, 'No checked predictions yet.');
        return;
    }
    view.matrix.forEach((row, i) => addRow(body, [DIRECTIONS[i], ...row.map(String)]));
}

export function createPage(): Page {
    let symbol = 'BTCUSDT';

    async function loadNews(): Promise<void> {
        const asked = symbol;
        const view = await getJson<SentimentView>(`/api/analysis/sentiment?symbol=${encodeURIComponent(asked)}`);
        // A slower answer for the previous symbol must not replace the current one.
        if (asked === symbol) renderNews(view);
    }

    async function submitSymbol(): Promise<void> {
        const next = normalizeSymbol(byId<HTMLInputElement>('newsSymbol').value);
        if (!next) {
            setBanner('Enter a symbol of 5 to 20 letters or digits, for example BTCUSDT.', true);
            return;
        }
        symbol = next;
        try {
            await loadNews();
            setBanner(`News sentiment for ${next} loaded.`, false);
        } catch (error) {
            setBanner(describeApiError(error), true);
        }
    }

    return {
        title: 'Signals',
        subtitle: 'News sentiment, ML accuracy and recent analysis signals. Read only.',
        pollMs: 15_000,
        loadedText: 'Signals loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
            byId('newsLoad').addEventListener('click', () => void submitSymbol());
            byId('newsSymbol').addEventListener('keydown', (e) => {
                if ((e as KeyboardEvent).key === 'Enter') void submitSymbol();
            });
        },
        async refresh() {
            const [rows, ml] = await Promise.all([
                getJson<SignalView[]>('/api/signals?limit=50'),
                getJson<MlView>('/api/analysis/ml'),
                loadNews(),
            ]);
            renderMl(ml);
            const body = byId('signalsBody');
            clear(body);
            setText(byId('signalCount'), String(rows.length));
            if (!rows.length) {
                addEmptyRow(body, 5, 'No signals since the bot started.');
                return;
            }
            for (const s of rows) {
                addRow(body, [
                    formatTime(s.timestamp),
                    s.symbol,
                    { text: s.action.toUpperCase(), tone: actionTone(s.action) },
                    formatNumber(s.price),
                    formatFractionPct(s.confidence, 0),
                ]);
            }
        },
    };
}
