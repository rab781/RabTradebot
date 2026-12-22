jest.mock('axios');
const create = jest.fn();
jest.mock('../src/services/databaseService', () => ({
    AI_TIMING_SOURCE: 'ai-timing',
    getPrisma: () => ({ errorLog: { create } }),
}));

import axios from 'axios';
import * as fs from 'fs';
import * as path from 'path';
import { ChutesService } from '../src/services/chutesService';

const post = axios.post as jest.Mock;
const articles = [{ title: 'Bitcoin rises', summary: 's', source: 'src', url: 'https://example.com/a' }];
const reply = (usage?: object) => ({
    data: { choices: [{ message: { content: '{"overallSentiment":"BULLISH"}' } }], usage },
});

describe('F9-10 AI request timing', () => {
    const previousKey = process.env.CHUTES_API_KEY;
    let service: ChutesService;

    beforeEach(() => {
        process.env.CHUTES_API_KEY = 'test-key';
        create.mockReset().mockResolvedValue({});
        post.mockReset();
        service = new ChutesService();
    });
    afterAll(() => {
        if (previousKey === undefined) delete process.env.CHUTES_API_KEY;
        else process.env.CHUTES_API_KEY = previousKey;
    });

    it('stores duration and tokens once per request, not for cached answers', async () => {
        post.mockResolvedValue(reply({ total_tokens: 321 }));
        await service.analyzeRealNews('BTCUSDT', articles, []);
        await service.analyzeRealNews('BTCUSDT', articles, []);

        expect(post).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledTimes(1);
        const { data } = create.mock.calls[0][0];
        expect(data).toMatchObject({ level: 'INFO', source: 'ai-timing', symbol: 'BTCUSDT' });
        expect(data.message).toMatch(/^\[AI\] \[TIMING\] symbol=BTCUSDT op=real_news status=done duration=\d+ms tokens_used=321$/);
        expect(JSON.stringify(data)).not.toContain('test-key');
    });

    it('stores a failed request and still reports the failure', async () => {
        post.mockRejectedValue(new Error('status code 429'));
        await expect(service.analyzeRealNews('BTCUSDT', articles, [])).rejects.toThrow('429');
        const { data } = create.mock.calls[0][0];
        expect(data.level).toBe('WARN');
        expect(JSON.parse(data.metadata)).toMatchObject({ operation: 'real_news', tokensUsed: null, error: 'status code 429' });
    });

    it('does not fail the analysis when the database write fails', async () => {
        create.mockRejectedValue(new Error('db locked'));
        post.mockResolvedValue(reply());
        await expect(service.analyzeRealNews('BTCUSDT', articles, [])).resolves.toMatchObject({ overallSentiment: 'BULLISH' });
    });
});

describe('F9-16 log prefix', () => {
    it('has no old-style service prefix left in the /analyze services', () => {
        for (const file of ['publicCryptoService', 'TradingViewService', 'advancedAnalyzer', 'technicalAnalyzer', 'simpleComprehensiveAnalyzer']) {
            const source = fs.readFileSync(path.join(__dirname, `../src/services/${file}.ts`), 'utf8');
            expect(source).not.toMatch(/\[(\w+Service|\w+Analyzer|Cache HIT)\]/);
        }
    });
});
