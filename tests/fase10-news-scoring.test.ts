import {
    scoreText,
    authorityWeight,
    titleSimilarity,
    dedupeArticles,
    redditWeight,
    buildFearGreed,
    formatFearGreedLine,
    tokenize,
    CRYPTO_LEXICON,
    REDDIT_DECAY_AFTER_MS,
} from '../src/services/newsScoring';
import { NewsItem } from '../src/services/newsAnalyzer';

describe('F10-9 rule-based scoring', () => {
    test('plain positive and negative words score +1 and -1', () => {
        expect(scoreText('Bitcoin rally continues')).toBe(1);
        expect(scoreText('Ether crash deepens')).toBe(-1);
    });

    test('matches whole words only, so "upgrade" is not "up"', () => {
        expect(scoreText('Network upgrade ships')).toBe(0);
    });

    test('a negator flips the sign', () => {
        expect(scoreText('Analysts say not a crash')).toBe(1);
        expect(scoreText('No hack reported this week')).toBe(1);
    });

    test('an intensity word multiplies the sentiment word by 1.5', () => {
        expect(scoreText('massive rally')).toBeCloseTo(1.5);
        expect(scoreText('rally')).toBe(1);
    });

    test('"to fail again" is neutral', () => {
        expect(scoreText('The plan is set to fail again')).toBe(0);
    });

    test('tokenize lowercases and splits on punctuation', () => {
        expect(tokenize('XRP: Breaks $2.50!')).toEqual(['xrp', 'breaks', '2', '50']);
    });
});

describe('F10-10 domain lexicon', () => {
    test('lexicon phrases carry their own weight', () => {
        expect(scoreText('SEC lawsuit filed against exchange')).toBe(-5);
        expect(scoreText('ETF approval announced')).toBe(5);
    });

    test('a lexicon phrase is not counted twice by the word list', () => {
        // "partnership" is both a positive word (+1) and a lexicon entry (1.5). The lexicon wins, so it counts once.
        expect(scoreText('new partnership')).toBe(1.5);
        expect(scoreText('institutional buy')).toBe(3);
    });

    test('neutral phrases cancel the words inside them', () => {
        expect(scoreText('dip buying into the correction normal range')).toBe(0);
    });

    test('lexicon file loads with all three sections', () => {
        expect(Object.keys(CRYPTO_LEXICON.positive).length).toBeGreaterThan(0);
        expect(Object.keys(CRYPTO_LEXICON.negative).length).toBeGreaterThan(0);
        expect(CRYPTO_LEXICON.neutral.length).toBeGreaterThan(0);
    });
});

describe('F10-12 source authority', () => {
    test('known outlets get their tier weight', () => {
        expect(authorityWeight('CoinDesk')).toBe(1.5);
        expect(authorityWeight('CoinTelegraph')).toBe(1.2);
    });

    test('CryptoPanic items use the domain after the slash', () => {
        expect(authorityWeight('CryptoPanic/coindesk.com')).toBe(1.0);
        expect(authorityWeight('CoinDesk/extra')).toBe(1.5);
    });

    test('unknown sources weigh 1.0', () => {
        expect(authorityWeight('SomeBlog')).toBe(1.0);
    });
});

describe('F10-11 deduplication', () => {
    const item = (title: string, source: string): NewsItem => ({
        title,
        url: `https://x/${source}/${title.length}`,
        source,
        publishedAt: new Date(0),
        summary: '',
    });

    test('identical and near-identical titles are similar', () => {
        expect(titleSimilarity('Bitcoin hits new high today', 'Bitcoin hits new high today!')).toBe(1);
        expect(titleSimilarity('Bitcoin hits new high today', 'Bitcoin hits new high today, analysts say')).toBeGreaterThan(0.5);
    });

    test('unrelated titles are not similar', () => {
        expect(titleSimilarity('Ripple wins court ruling', 'Dogecoin meme season returns')).toBeLessThan(0.5);
    });

    test('keeps the more authoritative copy of a duplicated story', () => {
        const kept = dedupeArticles([
            item('XRP breaks 2.50 resistance in fresh rally', 'CoinTelegraph'),
            item('XRP breaks 2.50 resistance in fresh rally', 'CoinDesk'),
            item('Ethereum staking inflows climb', 'Decrypt'),
        ]);
        expect(kept).toHaveLength(2);
        expect(kept[0].source).toBe('CoinDesk');
        expect(kept[1].source).toBe('Decrypt');
    });
});

describe('F10-4 Reddit weighting', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    const post = (score: number, numComments: number, ageMs = 0) => ({
        score,
        numComments,
        createdAt: new Date(now - ageMs),
    });

    test('more engagement gives more weight', () => {
        expect(redditWeight(post(100, 50), now)).toBeGreaterThan(redditWeight(post(5, 50), now));
    });

    test('few comments never make the weight negative', () => {
        expect(redditWeight(post(10, 1), now)).toBeGreaterThan(0);
    });

    test('posts older than 12 hours count half', () => {
        const fresh = redditWeight(post(10, 20), now);
        const old = redditWeight(post(10, 20, REDDIT_DECAY_AFTER_MS + 1), now);
        expect(old).toBeCloseTo(fresh * 0.5);
    });
});

describe('F10-7 Fear & Greed index', () => {
    test('reads today and labels the trend against yesterday', () => {
        const result = buildFearGreed([
            { value: '72', value_classification: 'Greed' },
            { value: '60', value_classification: 'Greed' },
        ]);
        expect(result).toEqual({ value: 72, label: 'Greed', trend: 'improving' });
    });

    test('a small change is stable', () => {
        const result = buildFearGreed([
            { value: '50', value_classification: 'Neutral' },
            { value: '52', value_classification: 'Neutral' },
        ]);
        expect(result?.trend).toBe('stable');
    });

    test('a falling index is worsening', () => {
        const result = buildFearGreed([
            { value: '20', value_classification: 'Extreme Fear' },
            { value: '30', value_classification: 'Fear' },
        ]);
        expect(result?.trend).toBe('worsening');
    });

    test('formats the Telegram line with the trend arrow', () => {
        expect(formatFearGreedLine({ value: 72, label: 'Greed', trend: 'improving' }))
            .toBe('📊 Fear & Greed Index: 72 (Greed) ↑ improving');
    });

    test('empty or invalid data gives null', () => {
        expect(buildFearGreed([])).toBeNull();
        expect(buildFearGreed([{ value: 'abc' }])).toBeNull();
    });
});
