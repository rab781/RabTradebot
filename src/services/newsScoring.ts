/**
 * Pure scoring helpers for news and Reddit text (Fase 10).
 * No network or config access, so every rule here can be tested directly.
 */
import lexiconRaw from '../data/cryptoSentimentLexicon.json';
import type { NewsItem, RedditPost } from './newsAnalyzer';

// ─── Word lists ───────────────────────────────────────────────────────────────

export const POSITIVE_WORDS = ['surge', 'bull', 'up', 'gain', 'positive', 'rise', 'growth', 'bullish',
    'breakthrough', 'support', 'adoption', 'partnership', 'record', 'rally', 'soar',
    'recover', 'inflow', 'buy', 'high', 'profit', 'win', 'moon', 'pump'];

export const NEGATIVE_WORDS = ['crash', 'bear', 'down', 'loss', 'negative', 'fall', 'decline', 'bearish',
    'resistance', 'ban', 'hack', 'scam', 'fraud', 'fear', 'dump', 'sell', 'outflow',
    'warning', 'collapse', 'suspect', 'penalty', 'fine', 'low', 'panic'];

/** F10-9: a negator in front of a sentiment word flips its sign. */
export const NEGATORS = new Set(['not', 'no', 'never', 'without', 'nor', 'cannot', 'cant', "can't",
    "won't", "doesn't", "isn't", "don't", "didn't"]);

/** F10-9: an intensity word in front of a sentiment word multiplies it. */
export const INTENSIFIERS = new Set(['massive', 'huge', 'major', 'significant']);
export const INTENSIFIER_WEIGHT = 1.5;

// ─── Domain lexicon (F10-10) ──────────────────────────────────────────────────

export interface CryptoLexicon {
    positive: Record<string, number>;
    negative: Record<string, number>;
    neutral: string[];
}

export const CRYPTO_LEXICON: CryptoLexicon = lexiconRaw as CryptoLexicon;

// ─── Tokenising ───────────────────────────────────────────────────────────────

export function tokenize(text: string): string[] {
    return text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
}

/**
 * Sentiment score of one text.
 * 1. Lexicon phrases are scored first and removed, so their words are not counted again.
 * 2. Neutral phrases are removed with a score of 0.
 * 3. Remaining words are scored, with negation (flip) and intensity (x1.5) looked up
 *    within the two tokens before each sentiment word.
 */
export function scoreText(text: string, lexicon: CryptoLexicon = CRYPTO_LEXICON): number {
    let working = ` ${tokenize(text).join(' ')} `;
    let score = 0;

    const phrases: Array<[string, number]> = [
        ...Object.entries(lexicon.positive),
        ...Object.entries(lexicon.negative),
    ].sort((a, b) => b[0].length - a[0].length);

    for (const [phrase, value] of phrases) {
        const needle = ` ${phrase} `;
        const hits = working.split(needle).length - 1;
        if (hits > 0) {
            score += hits * value;
            working = working.split(needle).join(' | ');
        }
    }
    for (const phrase of lexicon.neutral) {
        working = working.split(` ${phrase} `).join(' | ');
    }

    const tokens = working.split(/\s+/).filter((t) => t && t !== '|');
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        let sign = 0;
        if (POSITIVE_WORDS.includes(token)) sign = 1;
        else if (NEGATIVE_WORDS.includes(token)) sign = -1;
        if (sign === 0) continue;

        let magnitude = 1;
        const window = tokens.slice(Math.max(0, i - 2), i);
        if (window.some((w) => NEGATORS.has(w))) sign = -sign;
        if (window.some((w) => INTENSIFIERS.has(w))) magnitude *= INTENSIFIER_WEIGHT;
        score += sign * magnitude;
    }

    return score;
}

// ─── Relevance to a coin (F10-6) ──────────────────────────────────────────────

/** Names that identify a coin in any case. Its ticker counts only in capitals: "near" and "link" are also plain words. */
const COIN_NAMES: Record<string, string[]> = {
    BTC: ['bitcoin'],
    ETH: ['ethereum', 'ether'],
    SOL: ['solana'],
    BNB: ['binance coin', 'bnb chain'],
    XRP: ['ripple'],
    DOGE: ['dogecoin'],
    ADA: ['cardano'],
    DOT: ['polkadot'],
    MATIC: ['polygon'],
    AVAX: ['avalanche'],
    LINK: ['chainlink'],
    UNI: ['uniswap'],
    ATOM: ['cosmos'],
    NEAR: ['near protocol'],
};

export function mentionsCoin(text: string, coin: string): boolean {
    const ticker = coin.toUpperCase();
    if (!/^[A-Z0-9]+$/.test(ticker)) return false;
    if (new RegExp(`\\b${ticker}\\b`).test(text)) return true;
    return (COIN_NAMES[ticker] ?? []).some((name) => new RegExp(`\\b${name}\\b`, 'i').test(text));
}

/**
 * 'coin' when the text is about this coin, 'market' for general crypto news, null when it
 * does not belong. For an altcoin, news about Bitcoin alone does not belong.
 */
export function newsRelevance(text: string, coin: string): 'coin' | 'market' | null {
    if (mentionsCoin(text, coin)) return 'coin';
    if (mentionsCoin(text, 'BTC')) return null;
    return /crypto|blockchain/i.test(text) ? 'market' : null;
}

// ─── Source authority (F10-12) ────────────────────────────────────────────────

const AUTHORITY: Array<[string, number]> = [
    ['CoinDesk', 1.5],
    ['BitcoinMagazine', 1.35],
    ['CoinTelegraph', 1.2],
    ['AMBCrypto', 1.1],
];

export function authorityWeight(source: string): number {
    const hit = AUTHORITY.find(([name]) => source === name || source.startsWith(`${name}/`));
    return hit ? hit[1] : 1.0;
}

// ─── Deduplication (F10-11) ───────────────────────────────────────────────────

export const DUPLICATE_SIMILARITY = 0.8;

function normaliseTitle(title: string): string {
    return title.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function bigrams(text: string): Map<string, number> {
    const counts = new Map<string, number>();
    const s = ` ${text} `;
    for (let i = 0; i < s.length - 1; i++) {
        const gram = s.slice(i, i + 2);
        counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    return counts;
}

/** Dice coefficient on character bigrams, 0..1. */
export function titleSimilarity(a: string, b: string): number {
    const x = normaliseTitle(a);
    const y = normaliseTitle(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    const gx = bigrams(x);
    const gy = bigrams(y);
    let overlap = 0;
    let totalX = 0;
    let totalY = 0;
    for (const n of gx.values()) totalX += n;
    for (const n of gy.values()) totalY += n;
    for (const [gram, n] of gx) overlap += Math.min(n, gy.get(gram) ?? 0);
    return (2 * overlap) / (totalX + totalY);
}

/**
 * Keeps one article from each group of near-identical titles: the one from the
 * more authoritative source, or the first seen when the authority is equal.
 */
export function dedupeArticles(items: NewsItem[], threshold: number = DUPLICATE_SIMILARITY): NewsItem[] {
    const kept: NewsItem[] = [];
    for (const item of items) {
        const idx = kept.findIndex((k) => titleSimilarity(k.title, item.title) >= threshold);
        if (idx === -1) {
            kept.push(item);
        } else if (authorityWeight(item.source) > authorityWeight(kept[idx].source)) {
            kept[idx] = item;
        }
    }
    return kept;
}

// ─── Reddit weighting (F10-4) ─────────────────────────────────────────────────

export const REDDIT_DECAY_AFTER_MS = 12 * 60 * 60 * 1000;

/**
 * weight = log2(score + 1) * (1 + log2(comments / 10)), with the comment term
 * floored at 0 so that a thread with few comments is not given a negative weight.
 * Posts older than 12 hours count half.
 */
export function redditWeight(post: Pick<RedditPost, 'score' | 'numComments' | 'createdAt'>, now: number = Date.now()): number {
    const engagement = Math.log2(Math.max(post.score, 1) + 1);
    const commentFactor = 1 + Math.max(0, Math.log2(Math.max(post.numComments, 1) / 10));
    const age = now - post.createdAt.getTime();
    const decay = age > REDDIT_DECAY_AFTER_MS ? 0.5 : 1;
    return engagement * commentFactor * decay;
}

// ─── Ranking and display (F10-13, F10-14) ─────────────────────────────────────

export interface RankedArticle {
    item: NewsItem;
    relevancePct: number;
    sentimentScore: number;
}

/**
 * Relevance = 50% recency (1 at 0 h, 0 at 24 h or older)
 *           + 30% sentiment intensity (|score| up to 3)
 *           + 20% source authority (1.0 at baseline, 1.5 at the top tier).
 */
export function rankArticles(items: NewsItem[], now: number = Date.now()): RankedArticle[] {
    return items
        .map((item) => {
            const ageHours = Math.max(0, (now - item.publishedAt.getTime()) / 3_600_000);
            const recency = Math.max(0, 1 - ageHours / 24);
            const sentimentScore = scoreText(`${item.title} ${item.summary}`);
            const intensity = Math.min(1, Math.abs(sentimentScore) / 3);
            const authority = Math.min(1, Math.max(0, (authorityWeight(item.source) - 1) / 0.5));
            const relevance = 0.5 * recency + 0.3 * intensity + 0.2 * authority;
            return { item, relevancePct: Math.round(relevance * 100), sentimentScore };
        })
        .sort((a, b) => b.relevancePct - a.relevancePct);
}

export function timeAgo(date: Date, now: number = Date.now()): string {
    const minutes = Math.max(0, Math.round((now - date.getTime()) / 60_000));
    if (minutes < 60) return `${minutes} menit lalu`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours} jam lalu`;
    return `${Math.round(hours / 24)} hari lalu`;
}

/** F10-13: two-line entry for one article, as in the roadmap example. */
export function formatRankedArticle(r: RankedArticle, now: number = Date.now()): string {
    const icon = r.sentimentScore > 0 ? '🟢 Bullish' : r.sentimentScore < 0 ? '🔴 Bearish' : '⚪ Neutral';
    const arrow = r.sentimentScore > 0 ? '📈' : r.sentimentScore < 0 ? '📉' : '📰';
    return `${arrow} [${r.item.source}] ${r.item.title}\n` +
        `   ⏰ ${timeAgo(r.item.publishedAt, now)} | 🎯 Relevance: ${r.relevancePct}% | Sentiment: ${icon}`;
}

// ─── Catalysts (F10-8, F10-14) ────────────────────────────────────────────────

export interface UpcomingEvent {
    title: string;
    date: Date;
    importance: number; // 1..5
}

/**
 * Coindar's response is parsed defensively: the list may sit at the top level or under `data`,
 * and field names vary. Events outside [now, now + days] are dropped.
 */
export function parseCoindarEvents(raw: any, now: number = Date.now(), days: number = 7): UpcomingEvent[] {
    const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    const horizon = now + days * 86_400_000;
    const events: UpcomingEvent[] = [];
    for (const e of list) {
        const title = String(e?.title ?? '').trim();
        const date = new Date(e?.date_event ?? e?.date ?? '');
        if (!title || Number.isNaN(date.getTime())) continue;
        if (date.getTime() < now || date.getTime() > horizon) continue;
        const importance = Math.min(5, Math.max(1, Math.round(Number(e?.importance) || 3)));
        events.push({ title, date, importance });
    }
    return events.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** F10-14: the block shown when an event is inside the next 24 hours. Empty string otherwise. */
export function formatCatalystBlock(events: UpcomingEvent[], symbol: string, now: number = Date.now()): string {
    const soon = events.filter((e) => e.date.getTime() - now <= 86_400_000);
    if (soon.length === 0) return '';
    const lines = soon.map((e) => {
        const hours = Math.max(0, Math.round((e.date.getTime() - now) / 3_600_000));
        return `• ${symbol}: [${e.importance}/5 importance] "${e.title}" — in ${hours} hours`;
    });
    return `⚡ UPCOMING CATALYST (< 24h):\n${lines.join('\n')}\n⚠️ High volatility expected around this event`;
}

// ─── Historical accuracy (F10-17) ─────────────────────────────────────────────

export interface SentimentSample {
    day: string; // YYYY-MM-DD (UTC)
    sentimentScore: number;
}

export interface DailyBar {
    day: string; // YYYY-MM-DD (UTC)
    changePct: number; // (close - open) / open * 100
}

export function utcDay(date: Date): string {
    return date.toISOString().slice(0, 10);
}

/** Daily bars from Binance kline rows: [openTime, open, high, low, close, ...]. */
export function dailyBarsFromKlines(klines: any[]): DailyBar[] {
    const bars: DailyBar[] = [];
    for (const k of klines || []) {
        const open = Number(k?.[1]);
        const close = Number(k?.[4]);
        const openTime = Number(k?.[0]);
        if (!Number.isFinite(open) || !Number.isFinite(close) || open === 0 || !Number.isFinite(openTime)) continue;
        bars.push({ day: utcDay(new Date(openTime)), changePct: ((close - open) / open) * 100 });
    }
    return bars;
}

export interface SentimentAccuracy {
    evaluated: number;
    correct: number;
    accuracyPct: number | null;
}

/**
 * For each day with a clear sentiment (|average| >= threshold) and a price bar,
 * the signal is correct when the sentiment sign matches the day's price direction.
 * Days with a zero price move or a weak sentiment are not counted.
 */
export function scoreSentimentAccuracy(
    samples: SentimentSample[],
    bars: DailyBar[],
    threshold: number = 0.5
): SentimentAccuracy {
    const byDay = new Map<string, { sum: number; n: number }>();
    for (const s of samples) {
        const cur = byDay.get(s.day) ?? { sum: 0, n: 0 };
        cur.sum += s.sentimentScore;
        cur.n += 1;
        byDay.set(s.day, cur);
    }
    let evaluated = 0;
    let correct = 0;
    for (const bar of bars) {
        const day = byDay.get(bar.day);
        if (!day || day.n === 0 || bar.changePct === 0) continue;
        const avg = day.sum / day.n;
        if (Math.abs(avg) < threshold) continue;
        evaluated += 1;
        if (Math.sign(avg) === Math.sign(bar.changePct)) correct += 1;
    }
    return {
        evaluated,
        correct,
        accuracyPct: evaluated === 0 ? null : Math.round((correct / evaluated) * 1000) / 10,
    };
}

// ─── Fear & Greed (F10-7) ─────────────────────────────────────────────────────

export interface FearGreedIndex {
    value: number;
    label: string;
    trend: 'improving' | 'worsening' | 'stable';
}

export function formatFearGreedLine(f: FearGreedIndex): string {
    const arrow = f.trend === 'improving' ? '↑ improving' : f.trend === 'worsening' ? '↓ worsening' : '→ stable';
    return `📊 Fear & Greed Index: ${f.value} (${f.label}) ${arrow}`;
}

/** Trend is today against yesterday; a change of 3 points or less is stable. */
export function buildFearGreed(rows: Array<{ value: string | number; value_classification?: string }>): FearGreedIndex | null {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const today = Number(rows[0].value);
    if (!Number.isFinite(today)) return null;
    const yesterday = rows.length > 1 ? Number(rows[1].value) : today;
    const delta = Number.isFinite(yesterday) ? today - yesterday : 0;
    const trend: FearGreedIndex['trend'] = delta > 3 ? 'improving' : delta < -3 ? 'worsening' : 'stable';
    return {
        value: today,
        label: rows[0].value_classification || 'Unknown',
        trend,
    };
}
