// F8-19 (MVP): recent analysis signals. The bot keeps the last 50 in memory, so the
// list starts empty after a restart. Multi-agent widgets wait for Fase 7.
import type { Page } from '../main';
import { getJson, SignalView } from '../api';
import { formatFractionPct, formatNumber, formatTime } from '../format';
import { addEmptyRow, addRow, byId, clear, mountTemplate, setText, Tone } from '../ui';

const TEMPLATE = `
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

export function createPage(): Page {
    return {
        title: 'Signals',
        subtitle: 'Recent analysis signals. Read only.',
        pollMs: 15_000,
        loadedText: 'Signals loaded. Read only.',
        mount(container) {
            mountTemplate(container, TEMPLATE);
        },
        async refresh() {
            const rows = await getJson<SignalView[]>('/api/signals?limit=50');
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
