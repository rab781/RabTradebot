import axios from 'axios';
import { NewsAnalyzer } from '../src/services/newsAnalyzer';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('F10-1 / F10-2 Reddit authenticated access', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.REDDIT_CLIENT_ID;
        delete process.env.REDDIT_CLIENT_SECRET;
    });

    afterAll(() => {
        process.env = saved;
    });

    test('without credentials, Reddit is read anonymously', async () => {
        mockedAxios.get.mockResolvedValue({ data: { data: { children: [] } } } as any);
        const analyzer = new NewsAnalyzer();

        await (analyzer as any).fetchSubreddit('Bitcoin', 'BTC');

        expect(mockedAxios.post).not.toHaveBeenCalled();
        const url = mockedAxios.get.mock.calls[0][0] as string;
        expect(url).toContain('https://www.reddit.com/r/Bitcoin/search.json');
    });

    test('with credentials, a bearer token is requested once and reused', async () => {
        process.env.REDDIT_CLIENT_ID = 'id';
        process.env.REDDIT_CLIENT_SECRET = 'secret';
        mockedAxios.post.mockResolvedValue({ data: { access_token: 'tok', expires_in: 3600 } } as any);
        mockedAxios.get.mockResolvedValue({ data: { data: { children: [] } } } as any);
        const analyzer = new NewsAnalyzer();

        await (analyzer as any).fetchSubreddit('Bitcoin', 'BTC');
        await (analyzer as any).fetchSubreddit('solana', 'SOL');

        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        const [tokenUrl, body] = mockedAxios.post.mock.calls[0] as unknown as [string, string];
        expect(tokenUrl).toBe('https://www.reddit.com/api/v1/access_token');
        expect(body).toBe('grant_type=client_credentials');

        const [url, config] = mockedAxios.get.mock.calls[0] as unknown as [string, any];
        expect(url).toContain('https://oauth.reddit.com/r/Bitcoin/search?');
        expect(config.headers.Authorization).toBe('bearer tok');
    });

    test('an expired token is requested again', async () => {
        process.env.REDDIT_CLIENT_ID = 'id';
        process.env.REDDIT_CLIENT_SECRET = 'secret';
        mockedAxios.post.mockResolvedValue({ data: { access_token: 'tok', expires_in: 3600 } } as any);
        mockedAxios.get.mockResolvedValue({ data: { data: { children: [] } } } as any);
        const analyzer = new NewsAnalyzer();

        await (analyzer as any).getRedditToken();
        (analyzer as any).redditToken.expiresAt = Date.now() - 1;
        await (analyzer as any).getRedditToken();

        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });
});
