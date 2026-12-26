import axios from 'axios';
import * as cheerio from 'cheerio';
import { ChutesService, ChutesAnalysis } from './chutesService';
import { guardAiCall } from '../utils/aiCallGuard';
import { logger } from '../utils/logger';
import {
    scoreText,
    authorityWeight,
    mentionsCoin,
    newsRelevance,
    dedupeArticles,
    redditWeight,
    buildFearGreed,
    formatFearGreedLine,
    FearGreedIndex,
    rankArticles,
    formatRankedArticle,
    parseCoindarEvents,
    formatCatalystBlock,
    UpcomingEvent,
    SentimentAccuracy,
    scoreSentimentAccuracy,
    dailyBarsFromKlines,
    utcDay,
} from './newsScoring';
import { getPrisma } from './databaseService';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface NewsItem {
    title: string;
    url: string;
    source: string;
    publishedAt: Date;
    summary: string;
}

export interface RedditPost {
    title: string;
    url: string;
    subreddit: string;
    score: number;
    numComments: number;
    createdAt: Date;
}

export interface NewsAnalysisResult {
    symbol: string;
    timestamp: Date;
    /** Backward-compatible shape — articles now use NewsItem instead of cryptocompare's NewsArticle */
    traditionalNews: {
        articles: NewsItem[];
        sentiment: string;
        score: number;
    };
    redditSentiment: {
        posts: RedditPost[];
        score: number;
        label: string;
    };
    combinedSentiment: {
        score: number;
        label: string;
        confidence: number;
    };
    summary: string;
    /** AI-powered deep analysis from Chutes (only present when ChutesService is configured) */
    aiAnalysis?: ChutesAnalysis;
    /** Terminal state of the AI attempt for this run (F9-9). */
    aiStatus: AiStatus;
    /** Wall time of the AI attempt in ms, when one was made (F9-10). */
    aiDurationMs?: number;
    /** Which engine produced the headline sentiment (F9-11). */
    sentimentSource: 'chutes' | 'keyword_fallback';
    /** Crypto Fear & Greed index (F10-7); null when unavailable. */
    fearGreedIndex?: FearGreedIndex | null;
    /** Upcoming events for the coin within 7 days (F10-8); empty without COINDAR_API_KEY. */
    upcomingEvents?: UpcomingEvent[];
}

export interface NewsRunOptions {
    /** Set false to skip the Chutes AI call (used by /news, which must stay fast). */
    withAi?: boolean;
}

export type AiStatus = 'done' | 'timeout' | 'error' | 'skip';

/** Upper bound for one AI call before the caller falls back (F9-9). */
export const AI_TIMEOUT_MS = 30_000;

// ─── Config ───────────────────────────────────────────────────────────────────

const RSS_SOURCES = [
    { url: 'https://cointelegraph.com/rss',                    name: 'CoinTelegraph' },
    { url: 'https://decrypt.co/feed',                          name: 'Decrypt'       },
    { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/',  name: 'CoinDesk'      },
    // F10-6: crypto-specific feeds (checked: respond 200 with items).
    { url: 'https://bitcoinmagazine.com/.rss/full/',           name: 'BitcoinMagazine' },
    { url: 'https://thedefiant.io/feed',                       name: 'TheDefiant'    },
    { url: 'https://ambcrypto.com/feed/',                      name: 'AMBCrypto'     },
    // Checked 2026-12-26. CryptoSlate answers bots with 403 and Blockworks has no items, so neither is listed.
    { url: 'https://www.theblock.co/rss.xml',                  name: 'TheBlock'      },
    { url: 'https://cryptopotato.com/feed/',                   name: 'CryptoPotato'  },
    { url: 'https://u.today/rss',                              name: 'UToday'        },
];

// Per-coin subreddit mapping (F10-3: LINK, UNI, ATOM, NEAR added)
const COIN_SUBREDDITS: Record<string, string> = {
    BTC:  'Bitcoin',
    ETH:  'ethereum',
    SOL:  'solana',
    BNB:  'binance',
    XRP:  'Ripple',
    DOGE: 'dogecoin',
    ADA:  'cardano',
    DOT:  'dot',
    MATIC:'0xPolygon',
    AVAX: 'Avax',
    LINK: 'Chainlink',
    UNI:  'Uniswap',
    ATOM: 'cosmosnetwork',
    NEAR: 'NEARProtocol',
};

/** Searched by coin name for every coin, so a coin without its own subreddit still gets results (F10-3). */
const GENERAL_SUBREDDITS = ['CryptoCurrency', 'CryptoMarkets', 'algotrading'];

// ─── Class ────────────────────────────────────────────────────────────────────

export class NewsAnalyzer {
    private cryptoPanicKey: string | null;
    private chutesService: ChutesService | null;
    private redditToken: { value: string; expiresAt: number } | null = null;

    constructor(chutesService?: ChutesService) {
        this.cryptoPanicKey = process.env.CRYPTOPANIC_API_KEY || null;
        this.chutesService = chutesService || null;
    }

    /** Inject ChutesService after construction (e.g. from bot init order) */
    setChutesService(chutesService: ChutesService) {
        this.chutesService = chutesService;
    }

    // ── Public API ────────────────────────────────────────────────────────────

    async analyzeNews(symbol: string): Promise<string> {
        const result = await this.analyzeComprehensiveNews(symbol);
        return this.formatBasicAnalysis(result);
    }

    async analyzeComprehensiveNews(symbol: string, currentPrice?: number, options: NewsRunOptions = {}): Promise<NewsAnalysisResult> {
        const coinName = this.getBaseCurrency(symbol);
        logger.info(`[SCRAPE] [START] symbol=${symbol} coin=${coinName}`);

        const [rssResult, redditResult, cryptoPanicResult, fearGreedResult, coindarResult] = await Promise.allSettled([
            this.fetchRSSFeeds(coinName),
            this.fetchReddit(coinName),
            this.fetchCryptoPanic(coinName),
            this.fetchFearGreed(),
            this.fetchCoindar(coinName),
        ]);
        const upcomingEvents: UpcomingEvent[] =
            coindarResult.status === 'fulfilled' ? coindarResult.value : [];
        if (coindarResult.status === 'rejected') {
            logger.warn(`[SCRAPE] [COINDAR][ERROR] symbol=${symbol} message=${coindarResult.reason?.message || coindarResult.reason}`);
        }

        // F10-11: the same story from several feeds is counted once.
        const articles: NewsItem[] = dedupeArticles([
            ...(rssResult.status         === 'fulfilled' ? rssResult.value         : []),
            ...(cryptoPanicResult.status === 'fulfilled' ? cryptoPanicResult.value : []),
        ]);
        // F10-7: macro sentiment; null when the index cannot be fetched.
        const fearGreedIndex: FearGreedIndex | null =
            fearGreedResult.status === 'fulfilled' ? fearGreedResult.value : null;
        const reddit: RedditPost[] = redditResult.status === 'fulfilled' ? redditResult.value : [];

        const rssCount = rssResult.status === 'fulfilled' ? rssResult.value.length : 0;
        const cryptoPanicCount = cryptoPanicResult.status === 'fulfilled' ? cryptoPanicResult.value.length : 0;
        const redditCount = redditResult.status === 'fulfilled' ? redditResult.value.length : 0;
        logger.info(
            `[SCRAPE] [DONE] symbol=${symbol} rss=${rssCount} cryptopanic=${cryptoPanicCount} reddit=${redditCount} totalArticles=${articles.length}`
        );

        if (rssResult.status === 'rejected') {
            logger.warn(`[SCRAPE] [RSS][ERROR] symbol=${symbol} message=${rssResult.reason?.message || rssResult.reason}`);
        }
        if (redditResult.status === 'rejected') {
            logger.warn(`[SCRAPE] [REDDIT][ERROR] symbol=${symbol} message=${redditResult.reason?.message || redditResult.reason}`);
        }
        if (cryptoPanicResult.status === 'rejected') {
            logger.warn(`[SCRAPE] [CRYPTOPANIC][ERROR] symbol=${symbol} message=${cryptoPanicResult.reason?.message || cryptoPanicResult.reason}`);
        }

        // F10-9/F10-10: rule-based and lexicon scoring. F10-12: source authority multiplies each article.
        const newsScore   = this.scoreArticles(articles);
        const redditScore = this.scoreReddit(reddit);

        const combinedScore = articles.length > 0 && reddit.length > 0
            ? newsScore * 0.6 + redditScore * 0.4
            : articles.length > 0 ? newsScore : redditScore;

        const confidence = Math.min(
            Math.abs(combinedScore) * 10 + (articles.length + reddit.length) * 1.5,
            90
        );

        // If Chutes AI is configured, send REAL scraped data for deep analysis
        // Every AI attempt ends in exactly one of DONE / TIMEOUT / ERROR (F9-9).
        // When the AI does not produce a result, the keyword-based sentiment above
        // is still returned and marked as the source (F9-11).
        let aiAnalysis: ChutesAnalysis | undefined;
        let aiStatus: AiStatus = 'skip';
        let aiDurationMs: number | undefined;
        const aiWanted = options.withAi !== false;
        if (aiWanted && this.chutesService?.isConfigured() && (articles.length > 0 || reddit.length > 0)) {
            logger.info(`[AI] [START] symbol=${symbol} articles=${articles.length} reddit=${reddit.length}`);
            const outcome = await guardAiCall(
                () => this.chutesService!.analyzeRealNews(
                    symbol,
                    articles.map(a => ({ title: a.title, summary: a.summary, source: a.source, url: a.url })),
                    reddit.map(p => ({ title: p.title, subreddit: p.subreddit, score: p.score })),
                    currentPrice
                ),
                AI_TIMEOUT_MS,
            );
            aiDurationMs = outcome.durationMs;

            if (outcome.status === 'done') {
                aiAnalysis = outcome.value;
                aiStatus = 'done';
                logger.info(`[AI] [DONE] symbol=${symbol} waited=${outcome.durationMs}ms sentiment=${aiAnalysis.overallSentiment} direction=${aiAnalysis.marketMovement.direction} confidence=${aiAnalysis.marketMovement.confidence.toFixed(1)}%`);
            } else if (outcome.status === 'timeout') {
                aiStatus = 'timeout';
                logger.warn(`[AI] [TIMEOUT] symbol=${symbol} after ${AI_TIMEOUT_MS / 1000}s; using keyword sentiment`);
            } else {
                aiStatus = 'error';
                logger.warn(`[AI] [ERROR] symbol=${symbol} waited=${outcome.durationMs}ms message=${outcome.error}`);
            }
        } else {
            logger.info(`[AI] [SKIP] symbol=${symbol} configured=${this.chutesService?.isConfigured() ? 'yes' : 'no'} articles=${articles.length} reddit=${reddit.length}`);
        }

        // F10-16: keep the articles for later evaluation. Failures are logged and never block the reply.
        void this.persistArticles(symbol, articles);

        return {
            symbol,
            timestamp: new Date(),
            upcomingEvents,
            traditionalNews: {
                articles,
                sentiment: this.sentimentLabel(newsScore),
                score: newsScore,
            },
            redditSentiment: {
                posts: reddit,
                score: redditScore,
                label: this.sentimentLabel(redditScore),
            },
            combinedSentiment: {
                score: combinedScore,
                label: this.sentimentLabel(combinedScore),
                confidence,
            },
            summary: this.buildSummary(symbol, articles.length, reddit.length, combinedScore, confidence),
            aiAnalysis,
            aiStatus,
            aiDurationMs,
            sentimentSource: aiAnalysis ? 'chutes' : 'keyword_fallback',
            fearGreedIndex,
        };
    }

    formatBasicAnalysis(result: NewsAnalysisResult): string {
        let out = `📰 News Analysis for ${result.symbol}:\n\n`;

        if (result.traditionalNews.articles.length > 0) {
            out += `🔹 NEWS ARTICLES (${result.traditionalNews.articles.length} found):\n`;
            out += `Sentiment: ${result.traditionalNews.sentiment}\n\n`;
            out += `Top Headlines:\n`;
            // F10-13: ranked by relevance, top 3.
            rankArticles(result.traditionalNews.articles).slice(0, 3).forEach(r => {
                out += `${formatRankedArticle(r)}\n`;
            });
        } else {
            out += `🔹 NEWS: No significant news found\n`;
        }

        if (result.redditSentiment.posts.length > 0) {
            out += `\n🔹 REDDIT SENTIMENT (${result.redditSentiment.posts.length} posts):\n`;
            out += `Community Mood: ${result.redditSentiment.label}\n\n`;
            out += `Top Discussions:\n`;
            result.redditSentiment.posts.slice(0, 3).forEach(p => {
                out += `• [r/${p.subreddit}] ${p.title} (↑${p.score})\n`;
            });
        }

        // F10-7: macro context line.
        if (result.fearGreedIndex) {
            out += `\n${formatFearGreedLine(result.fearGreedIndex)}\n`;
        }
        // F10-14: catalyst block only when an event is within 24 hours.
        const catalyst = formatCatalystBlock(result.upcomingEvents ?? [], result.symbol);
        if (catalyst) {
            out += `\n${catalyst}\n`;
        }

        // If AI analysis is available, show it prominently instead of keyword-based sentiment
        if (result.aiAnalysis) {
            const ai = result.aiAnalysis;
            const sentEmoji = ai.overallSentiment === 'BULLISH' ? '🟢' : ai.overallSentiment === 'BEARISH' ? '🔴' : '🟡';
            const dirEmoji  = ai.marketMovement.direction === 'UP' ? '📈' : ai.marketMovement.direction === 'DOWN' ? '📉' : '➡️';
            out += `\n🤖 AI ANALYSIS (Chutes — based on ${result.traditionalNews.articles.length} real articles + ${result.redditSentiment.posts.length} Reddit posts):\n`;
            out += `${sentEmoji} Overall: ${ai.overallSentiment}  ${dirEmoji} Direction: ${ai.marketMovement.direction} (${ai.marketMovement.confidence}% confidence)\n\n`;
            out += `📋 Key Factors:\n`;
            ai.keyFactors.slice(0, 3).forEach((f, i) => { out += `${i + 1}. ${f}\n`; });
            out += `\n⏰ Impact:\n`;
            out += `• 24h: ${ai.impactPrediction.shortTerm}\n`;
            out += `• 7d:  ${ai.impactPrediction.mediumTerm}\n`;
            out += `• 30d: ${ai.impactPrediction.longTerm}\n`;
        } else {
            out += `\n🎯 COMBINED SENTIMENT: ${result.combinedSentiment.label}\n`;
            out += `Confidence: ${result.combinedSentiment.confidence.toFixed(1)}%\n`;
        }

        return out;
    }

    // ── Fetchers ──────────────────────────────────────────────────────────────

    private async fetchRSSFeeds(coinName: string): Promise<NewsItem[]> {
        const settled = await Promise.allSettled(
            RSS_SOURCES.map(s => this.fetchSingleRSS(s.url, s.name, coinName))
        );
        const articles: NewsItem[] = [];
        settled.forEach((r, i) => {
            if (r.status === 'fulfilled') articles.push(...r.value);
            else logger.warn(`[SCRAPE] [RSS][SOURCE] ${RSS_SOURCES[i].name} failed message=${r.reason?.message ?? r.reason}`);
        });
        // F10-6: news about the coin itself comes before general market news, so the cut below keeps it.
        const own = new Set(articles.filter(a => mentionsCoin(`${a.title} ${a.summary}`, coinName)));
        return articles
            .sort((a, b) =>
                Number(own.has(b)) - Number(own.has(a)) || b.publishedAt.getTime() - a.publishedAt.getTime())
            .slice(0, 25);
    }

    private async fetchSingleRSS(url: string, sourceName: string, coinName: string): Promise<NewsItem[]> {
        const response = await axios.get(url, {
            timeout: 8000,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CryptoBot/1.0)' },
        });

        const $ = cheerio.load(response.data, { xmlMode: true });
        const articles: NewsItem[] = [];

        $('item').each((_, el) => {
            const title = $(el).find('title').first().text().trim();
            if (!title) return;

            const link      = $(el).find('link').first().text().trim()
                           || $(el).find('link').attr('href')
                           || '';
            const pubDate   = $(el).find('pubDate').first().text().trim();
            const rawDesc   = $(el).find('description').first().text();
            const summary   = rawDesc.replace(/<[^>]*>/g, '').trim().slice(0, 300);

            if (newsRelevance(`${title} ${summary}`, coinName)) {
                articles.push({
                    title,
                    url: link,
                    source: sourceName,
                    publishedAt: pubDate ? new Date(pubDate) : new Date(),
                    summary,
                });
            }
        });

        return articles;
    }

    private async fetchReddit(coinName: string): Promise<RedditPost[]> {
        const coinUpper = coinName.toUpperCase();
        const specificSub = COIN_SUBREDDITS[coinUpper];
        const subreddits = specificSub
            ? [specificSub, ...GENERAL_SUBREDDITS]
            : GENERAL_SUBREDDITS;

        const settled = await Promise.allSettled(
            subreddits.map(sub => this.fetchSubreddit(sub, coinName))
        );

        const posts: RedditPost[] = [];
        settled.forEach((r, i) => {
            if (r.status === 'fulfilled') {
                posts.push(...r.value);
            } else {
                // F10-1 diagnosis: the per-subreddit failure was swallowed before, so Reddit=0 had no cause.
                const reason = r.reason as any;
                const status = reason?.response?.status ?? reason?.code ?? 'n/a';
                logger.warn(`[SCRAPE] [REDDIT][SUB] r/${subreddits[i]} failed status=${status} message=${reason?.message ?? reason}`);
            }
        });

        // Deduplicate by URL
        const seen = new Set<string>();
        return posts
            .filter(p => { if (seen.has(p.url)) return false; seen.add(p.url); return true; })
            .sort((a, b) => b.score - a.score)
            .slice(0, 15);
    }

    /**
     * F10-1: Reddit "script" app credentials (client_credentials grant, no user login).
     * Returns null when REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET are not set.
     */
    private async getRedditToken(): Promise<string | null> {
        const id = process.env.REDDIT_CLIENT_ID;
        const secret = process.env.REDDIT_CLIENT_SECRET;
        if (!id || !secret) return null;

        // Refresh one minute before expiry.
        if (this.redditToken && Date.now() < this.redditToken.expiresAt - 60_000) {
            return this.redditToken.value;
        }

        const basic = Buffer.from(`${id}:${secret}`).toString('base64');
        const response = await axios.post(
            'https://www.reddit.com/api/v1/access_token',
            'grant_type=client_credentials',
            {
                timeout: 8000,
                headers: {
                    Authorization: `Basic ${basic}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': this.redditUserAgent(),
                },
            }
        );
        const token: string | undefined = response.data?.access_token;
        if (!token) throw new Error('Reddit token response had no access_token');

        const expiresIn = Number(response.data?.expires_in) || 3600;
        this.redditToken = { value: token, expiresAt: Date.now() + expiresIn * 1000 };
        return token;
    }

    private redditUserAgent(): string {
        return process.env.REDDIT_USER_AGENT || 'CryptoNewsBot/1.0 (by /u/cryptobot)';
    }

    private async fetchSubreddit(subreddit: string, coinName: string): Promise<RedditPost[]> {
        const token = await this.getRedditToken();
        const base = token ? 'https://oauth.reddit.com' : 'https://www.reddit.com';
        const path = token ? 'search' : 'search.json';
        const url = `${base}/r/${subreddit}/${path}?q=${encodeURIComponent(coinName)}&sort=hot&limit=10&t=day`;
        const response = await axios.get(url, {
            timeout: 8000,
            headers: {
                'User-Agent': this.redditUserAgent(),
                'Accept': 'application/json',
                ...(token ? { Authorization: `bearer ${token}` } : {}),
            },
        });

        const children: any[] = response.data?.data?.children || [];
        return children.map(c => ({
            title:       c.data.title,
            url:         `https://reddit.com${c.data.permalink}`,
            subreddit:   c.data.subreddit,
            score:       c.data.score        || 0,
            numComments: c.data.num_comments || 0,
            createdAt:   new Date(c.data.created_utc * 1000),
        }));
    }

    /** Optional: CryptoPanic free tier — set CRYPTOPANIC_API_KEY in .env */
    private async fetchCryptoPanic(coinName: string): Promise<NewsItem[]> {
        if (!this.cryptoPanicKey) {
            // F10-5: say so instead of silently returning nothing.
            logger.info('[SCRAPE] [CRYPTOPANIC] No API key configured, skipping');
            return [];
        }

        const url = `https://cryptopanic.com/api/v1/posts/?auth_token=${this.cryptoPanicKey}&currencies=${coinName.toUpperCase()}&public=true&kind=news`;
        const response = await axios.get(url, { timeout: 8000 });
        const results: any[] = response.data?.results || [];

        return results.map(item => ({
            title:       item.title,
            url:         item.url,
            source:      `CryptoPanic/${item.domain || 'unknown'}`,
            publishedAt: new Date(item.published_at),
            summary:     item.title,
        }));
    }

    // ── Sentiment Helpers ─────────────────────────────────────────────────────

    private scoreArticles(articles: NewsItem[]): number {
        let score = 0;
        for (const a of articles) {
            score += scoreText(a.title + ' ' + a.summary) * authorityWeight(a.source);
        }
        return score;
    }

    private scoreReddit(posts: RedditPost[]): number {
        const now = Date.now();
        let score = 0;
        for (const post of posts) {
            score += scoreText(post.title) * redditWeight(post, now);
        }
        return score;
    }

    /**
     * F10-8: Coindar upcoming events. Requires COINDAR_API_KEY; otherwise returns [].
     * The endpoint and response shape are not verified without a key (see parseCoindarEvents).
     */
    private async fetchCoindar(coinName: string): Promise<UpcomingEvent[]> {
        const token = process.env.COINDAR_API_KEY;
        if (!token) return [];

        const iso = (d: Date) => d.toISOString().slice(0, 10);
        const now = new Date();
        const end = new Date(now.getTime() + 7 * 86_400_000);
        const response = await axios.get('https://coindar.org/api/v2/events', {
            timeout: 8000,
            params: {
                access_token: token,
                filter_coins: coinName.toUpperCase(),
                filter_date_start: iso(now),
                filter_date_end: iso(end),
            },
        });
        return parseCoindarEvents(response.data, now.getTime(), 7);
    }

    /** F10-16: store each article with its sentiment. Errors are logged, not thrown. */
    private async persistArticles(symbol: string, articles: NewsItem[]): Promise<void> {
        try {
            const prisma = getPrisma();
            const fetchedAt = new Date();
            for (const a of articles.slice(0, 25)) {
                if (!a.url) continue;
                const sentimentScore = scoreText(`${a.title} ${a.summary}`);
                const weight = authorityWeight(a.source);
                await prisma.newsArticle.upsert({
                    where: { symbol_url: { symbol, url: a.url } },
                    create: {
                        symbol,
                        title: a.title,
                        url: a.url,
                        source: a.source,
                        publishedAt: a.publishedAt,
                        sentimentScore,
                        authorityWeight: weight,
                        fetchedAt,
                    },
                    update: { sentimentScore, authorityWeight: weight, fetchedAt },
                });
            }
        } catch (error) {
            logger.warn(`[NEWS] [PERSIST][ERROR] symbol=${symbol} message=${(error as Error).message}`);
        }
    }

    /**
     * F10-17: how often the day's average article sentiment matched the day's
     * price direction, over the stored articles. `fetchDailyKlines` is injected so
     * the caller decides where prices come from.
     */
    async evaluateSentimentAccuracy(
        symbol: string,
        lookbackDays: number,
        fetchDailyKlines: (symbol: string, limit: number) => Promise<any[]>
    ): Promise<{ symbol: string; lookbackDays: number } & SentimentAccuracy> {
        const since = new Date(Date.now() - lookbackDays * 86_400_000);
        const rows = await getPrisma().newsArticle.findMany({
            where: { symbol, publishedAt: { gte: since } },
            select: { publishedAt: true, sentimentScore: true },
        });
        const samples = rows.map(r => ({ day: utcDay(r.publishedAt), sentimentScore: r.sentimentScore }));
        const klines = await fetchDailyKlines(symbol, lookbackDays + 2);
        return { symbol, lookbackDays, ...scoreSentimentAccuracy(samples, dailyBarsFromKlines(klines)) };
    }

    /**
     * F10-15: the /news reply. Top five articles with links, Reddit discussions,
     * the macro index, catalysts and the combined label.
     */
    formatNewsDigest(result: NewsAnalysisResult, now: number = Date.now()): string {
        const lines: string[] = [`📰 NEWS DIGEST — ${result.symbol}`, ''];

        const ranked = rankArticles(result.traditionalNews.articles, now).slice(0, 5);
        if (ranked.length === 0) {
            lines.push('No recent articles found.');
        } else {
            ranked.forEach((r, i) => {
                lines.push(`${i + 1}. ${formatRankedArticle(r, now)}`);
                if (r.item.url) lines.push(`   🔗 ${r.item.url}`);
            });
        }

        lines.push('');
        if (result.redditSentiment.posts.length > 0) {
            lines.push(`🗣️ Reddit: ${result.redditSentiment.label}`);
            result.redditSentiment.posts.slice(0, 3).forEach(p => {
                lines.push(`• [r/${p.subreddit}] ${p.title} (↑${p.score})`);
            });
        } else {
            lines.push('🗣️ Reddit: no posts found');
        }

        if (result.fearGreedIndex) lines.push(formatFearGreedLine(result.fearGreedIndex));

        const catalyst = formatCatalystBlock(result.upcomingEvents ?? [], result.symbol, now);
        if (catalyst) lines.push('', catalyst);

        lines.push('', `🎯 Combined: ${result.combinedSentiment.label} (confidence ${result.combinedSentiment.confidence.toFixed(1)}%)`);
        return lines.join('\n');
    }

    /** F10-7: alternative.me Fear & Greed index, free and without a key. */
    private async fetchFearGreed(): Promise<FearGreedIndex | null> {
        const response = await axios.get('https://api.alternative.me/fng/?limit=7', { timeout: 8000 });
        return buildFearGreed(response.data?.data || []);
    }

    private sentimentLabel(score: number): string {
        if (score >  5) return '🟢 Very Positive';
        if (score >  0) return '🟡 Slightly Positive';
        if (score < -5) return '🔴 Very Negative';
        if (score <  0) return '🟠 Slightly Negative';
        return '⚪ Neutral';
    }

    // ── Misc ──────────────────────────────────────────────────────────────────

    private buildSummary(symbol: string, newsCount: number, redditCount: number, score: number, confidence: number): string {
        return [
            `📊 News Analysis for ${symbol}`,
            `📰 News articles: ${newsCount}`,
            `🗣️  Reddit posts:  ${redditCount}`,
            `🎯 Sentiment:     ${this.sentimentLabel(score)}`,
            `📈 Confidence:    ${confidence.toFixed(1)}%`,
            `⏰ ${new Date().toLocaleString()}`,
        ].join('\n');
    }

    private getBaseCurrency(symbol: string): string {
        return symbol.replace(/USDT$|USD$|BUSD$|BTC$|ETH$/, '');
    }
}
