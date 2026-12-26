jest.mock('axios', () => ({ request: jest.fn() }));

import axios from 'axios';
import { recordServerTime } from '../src/services/binanceClock';
import { BinanceOrderService } from '../src/services/binanceOrderService';
import { formatInterruptedSession, LiveSessionMemory } from '../src/services/liveSessionMemory';

const request = axios.request as jest.Mock;
const refused = { response: { status: 400, data: { code: -1021, msg: 'Timestamp ahead' }, headers: {} } };

describe('Binance clock correction', () => {
    const env = { ...process.env };
    beforeEach(() => {
        request.mockReset();
        recordServerTime(1000, 1000, 1000); // back to no offset
        process.env.BINANCE_API_KEY = 'test-key';
        process.env.BINANCE_API_SECRET = 'test-secret';
    });
    afterAll(() => {
        process.env = env;
    });

    const calls = () => request.mock.calls.map(([c]) => new URL(c.url));
    const sentTime = (u: URL) => Number(u.searchParams.get('timestamp'));

    /** An exchange whose clock runs `skewMs` behind this computer. */
    function exchangeBehind(skewMs: number) {
        request.mockImplementation(async (config: { url: string }) => {
            const url = new URL(config.url);
            const serverTime = Date.now() - skewMs;
            if (url.pathname === '/api/v3/time') return { data: { serverTime }, headers: {} };
            if (sentTime(url) > serverTime + 1000) throw refused;
            return { data: { balances: [] }, headers: {} };
        });
    }

    it('syncs and signs again when the computer clock is ahead, then stays corrected', async () => {
        exchangeBehind(5000);
        const service = new BinanceOrderService();
        await expect(service.getAccountBalance()).resolves.toEqual([]);
        expect(calls().map((u) => u.pathname)).toEqual(['/api/v3/account', '/api/v3/time', '/api/v3/account']);
        expect(calls()[0].searchParams.get('signature')).not.toBe(calls()[2].searchParams.get('signature'));

        await service.getAccountBalance();
        expect(request).toHaveBeenCalledTimes(4);
    });

    it('gives up after one correction', async () => {
        request.mockImplementation(async (config: { url: string }) => {
            if (config.url.includes('/api/v3/time')) return { data: { serverTime: Date.now() }, headers: {} };
            throw refused;
        });
        await expect(new BinanceOrderService().getAccountBalance()).rejects.toThrow('-1021');
        expect(request).toHaveBeenCalledTimes(3);
    });

    it('reports the original error when the sync fails', async () => {
        request.mockImplementation(async (config: { url: string }) => {
            if (config.url.includes('/api/v3/time')) throw new Error('offline');
            throw refused;
        });
        await expect(new BinanceOrderService().getAccountBalance()).rejects.toThrow('-1021');
    });
});

describe('Interrupted live session', () => {
    it('lists a session until the user stops it', async () => {
        const rows = new Map<string, string>();
        const memory = new LiveSessionMemory({
            setUserPreference: async (id, key, value) => rows.set(`${id}|${key}`, value),
            getUsersByPreferenceKey: async (key) =>
                [...rows].filter(([k]) => k.endsWith(`|${key}`)).map(([k, value]) => ({ userId: Number(k.split('|')[0]), value })),
        });
        await memory.remember(1, 'BTCUSDT', new Date('2026-12-24T08:15:00Z'));
        await memory.remember(2, 'ETHUSDT', new Date('2026-12-24T08:15:00Z'));
        await memory.forget(2);
        const list = await memory.listInterrupted();
        expect(list).toEqual([{ userId: 1, symbol: 'BTCUSDT', startedAt: '2026-12-24T08:15:00.000Z' }]);
        expect(formatInterruptedSession(list[0])).toContain('/livetrade start BTCUSDT confirm');
    });
});
