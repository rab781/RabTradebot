import axios from 'axios';
import { mentionsCoin, newsRelevance } from '../src/services/newsScoring';
import { NewsAnalyzer } from '../src/services/newsAnalyzer';

jest.mock('axios');
const get = axios.get as jest.Mock;

describe('F10-6 which news belongs to a coin', () => {
    it('matches names in any case and tickers only as a word in capitals', () => {
        expect(mentionsCoin('solana hits a record', 'SOL')).toBe(true);
        expect(mentionsCoin('Traders buy SOL again', 'SOL')).toBe(true);
        expect(mentionsCoin('Court may resolve the case', 'SOL')).toBe(false);
        expect(mentionsCoin('Price is near a low, see the link', 'NEAR')).toBe(false);
        expect(mentionsCoin('Price is near a low, see the link', 'LINK')).toBe(false);
        expect(mentionsCoin('A new method for tokens', 'ETH')).toBe(false);
        expect(mentionsCoin('PEPE rallies', 'PEPE')).toBe(true);
    });

    it('drops Bitcoin-only news for an altcoin, and keeps market and shared news', () => {
        expect(newsRelevance('Bitcoin crypto fund sees outflows', 'XRP')).toBeNull();
        expect(newsRelevance('BTC slips as crypto sells off', 'XRP')).toBeNull();
        expect(newsRelevance('Bitcoin and XRP both slip', 'XRP')).toBe('coin');
        expect(newsRelevance('New crypto tax rules', 'XRP')).toBe('market');
        expect(newsRelevance('Football results', 'XRP')).toBeNull();
        expect(newsRelevance('Bitcoin crypto fund sees outflows', 'BTC')).toBe('coin');
    });
});

describe('news collection', () => {
    const rss = (titles: string[]) =>
        `<rss><channel>${titles.map((t, i) => `<item><title>${t}</title><link>https://x/${i}</link><pubDate>${new Date(Date.UTC(2026, 11, 26, 0, 60 - i)).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;

    it('keeps an older XRP story ahead of 30 newer general ones, and survives a broken feed', async () => {
        get.mockImplementation(async (url: string) => {
            if (url.includes('decrypt')) throw new Error('403');
            if (url.includes('cointelegraph')) return { data: rss([...Array(30).keys()].map((i) => `Crypto rule ${i}`).concat('XRP ledger upgrade')) };
            return { data: rss([]) };
        });
        const articles = await (new NewsAnalyzer() as any).fetchRSSFeeds('XRP');
        expect(articles).toHaveLength(25);
        expect(articles[0].title).toBe('XRP ledger upgrade');
        expect(articles[1].title).toBe('Crypto rule 0');
    });

    it('F10-3: searches the general subreddits for a coin without its own', async () => {
        get.mockResolvedValue({ data: { data: { children: [] } } });
        get.mockClear();
        await (new NewsAnalyzer() as any).fetchReddit('PEPE');
        const urls = get.mock.calls.map(([u]) => u as string);
        expect(urls.map((u) => /\/r\/(\w+)\//.exec(u)![1])).toEqual(['CryptoCurrency', 'CryptoMarkets', 'algotrading']);
        expect(urls.every((u) => u.includes('q=PEPE'))).toBe(true);
    });
});
