import {
    rankArticles,
    formatRankedArticle,
    timeAgo,
    parseCoindarEvents,
    formatCatalystBlock,
} from '../src/services/newsScoring';
import { NewsAnalyzer, NewsAnalysisResult } from '../src/services/newsAnalyzer';
import { NewsItem } from '../src/services/newsAnalyzer';

const NOW = Date.UTC(2026, 11, 2, 12);
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000);

const item = (title: string, source: string, hours: number, summary = ''): NewsItem => ({
    title,
    url: `https://example.com/${encodeURIComponent(title)}`,
    source,
    publishedAt: hoursAgo(hours),
    summary,
});

describe('F10-13 ranking and display', () => {
    test('a fresh, strongly worded article from a top source ranks first', () => {
        const ranked = rankArticles(
            [
                item('Market update', 'SomeBlog', 20),
                item('Massive rally as ETF approval lands', 'CoinDesk', 1),
            ],
            NOW
        );
        expect(ranked[0].item.source).toBe('CoinDesk');
        expect(ranked[0].relevancePct).toBeGreaterThan(ranked[1].relevancePct);
    });

    test('relevance is a percentage between 0 and 100', () => {
        const [r] = rankArticles([item('Bitcoin rally', 'CoinDesk', 0)], NOW);
        expect(r.relevancePct).toBeGreaterThanOrEqual(0);
        expect(r.relevancePct).toBeLessThanOrEqual(100);
    });

    test('formatted entry shows source, age, relevance and sentiment', () => {
        const [r] = rankArticles([item('Bitcoin rally continues', 'CoinDesk', 2)], NOW);
        const text = formatRankedArticle(r, NOW);
        expect(text.split('\n')[0]).toBe('📈 [CoinDesk] Bitcoin rally continues');
        expect(text).toContain('⏰ 2 jam lalu');
        expect(text).toContain('🎯 Relevance:');
        expect(text).toContain('Sentiment: 🟢 Bullish');
    });

    test('timeAgo uses minutes, hours, then days', () => {
        expect(timeAgo(new Date(NOW - 30 * 60_000), NOW)).toBe('30 menit lalu');
        expect(timeAgo(new Date(NOW - 5 * 3_600_000), NOW)).toBe('5 jam lalu');
        expect(timeAgo(new Date(NOW - 5 * 86_400_000), NOW)).toBe('5 hari lalu');
    });
});

describe('F10-8 Coindar events', () => {
    test('keeps events inside the 7-day window and drops past or far ones', () => {
        const raw = [
            { title: 'Listing on Exchange X', date_event: new Date(NOW + 8 * 3_600_000).toISOString(), importance: 5 },
            { title: 'Old event', date_event: new Date(NOW - 86_400_000).toISOString(), importance: 3 },
            { title: 'Far event', date_event: new Date(NOW + 30 * 86_400_000).toISOString(), importance: 2 },
        ];
        const events = parseCoindarEvents(raw, NOW, 7);
        expect(events.map((e) => e.title)).toEqual(['Listing on Exchange X']);
        expect(events[0].importance).toBe(5);
    });

    test('accepts a list under "data" and clamps importance to 1..5', () => {
        const raw = {
            data: [{ title: 'Halving talk', date: new Date(NOW + 3_600_000).toISOString(), importance: 9 }],
        };
        const events = parseCoindarEvents(raw, NOW, 7);
        expect(events[0].importance).toBe(5);
    });

    test('skips entries without a title or a valid date', () => {
        const events = parseCoindarEvents([{ title: '', date_event: '2026-12-03' }, { title: 'x', date_event: 'nope' }], NOW, 7);
        expect(events).toEqual([]);
    });

    test('unknown or missing payloads give no events', () => {
        expect(parseCoindarEvents(null, NOW, 7)).toEqual([]);
        expect(parseCoindarEvents({ error: 'unauthorized' }, NOW, 7)).toEqual([]);
    });
});

describe('F10-14 catalyst block', () => {
    test('shows the block only for events within 24 hours', () => {
        const soon = [{ title: 'Ripple v. SEC hearing', date: new Date(NOW + 8 * 3_600_000), importance: 5 }];
        const later = [{ title: 'Later event', date: new Date(NOW + 3 * 86_400_000), importance: 4 }];
        expect(formatCatalystBlock(soon, 'XRP', NOW)).toContain('⚡ UPCOMING CATALYST (< 24h):');
        expect(formatCatalystBlock(soon, 'XRP', NOW)).toContain('[5/5 importance] "Ripple v. SEC hearing" — in 8 hours');
        expect(formatCatalystBlock(later, 'XRP', NOW)).toBe('');
        expect(formatCatalystBlock([], 'XRP', NOW)).toBe('');
    });
});

describe('F10-15 /news digest', () => {
    const analyzer = new NewsAnalyzer();

    const result: NewsAnalysisResult = {
        symbol: 'XRPUSDT',
        timestamp: new Date(NOW),
        traditionalNews: {
            articles: [item('XRP rally on ETF approval', 'CoinDesk', 1, 'strong gains')],
            sentiment: 'Bullish',
            score: 2,
        },
        redditSentiment: { posts: [], score: 0, label: '⚪ Neutral' },
        combinedSentiment: { score: 2, label: '🟡 Slightly Positive', confidence: 25 },
        summary: '',
        aiStatus: 'skip',
        sentimentSource: 'keyword_fallback',
        fearGreedIndex: { value: 40, label: 'Fear', trend: 'stable' },
        upcomingEvents: [],
    };

    test('digest has the title, a numbered article with its link, the macro line and the combined label', () => {
        const text = analyzer.formatNewsDigest(result, NOW);
        expect(text.split('\n')[0]).toBe('📰 NEWS DIGEST — XRPUSDT');
        expect(text).toContain('1. 📈 [CoinDesk] XRP rally on ETF approval');
        expect(text).toContain('🔗 https://example.com/');
        expect(text).toContain('📊 Fear & Greed Index: 40 (Fear) → stable');
        expect(text).toContain('🎯 Combined: 🟡 Slightly Positive');
        expect(text).not.toContain('UPCOMING CATALYST');
    });

    test('digest includes the catalyst block when an event is within 24 hours', () => {
        const text = analyzer.formatNewsDigest(
            {
                ...result,
                upcomingEvents: [{ title: 'Mainnet launch', date: new Date(NOW + 2 * 3_600_000), importance: 4 }],
            },
            NOW
        );
        expect(text).toContain('⚡ UPCOMING CATALYST (< 24h):');
    });

    test('digest handles no articles and no Reddit posts', () => {
        const text = analyzer.formatNewsDigest(
            { ...result, traditionalNews: { articles: [], sentiment: 'Neutral', score: 0 }, fearGreedIndex: null },
            NOW
        );
        expect(text).toContain('No recent articles found.');
        expect(text).toContain('🗣️ Reddit: no posts found');
    });
});
