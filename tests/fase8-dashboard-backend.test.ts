import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createApiRouter, setLiveStatusProvider, toTradeView, LiveStatusView } from '../src/api/apiRouter';
import { dashboardUrl, issueDashboardToken, requireJwt, signJwt, verifyJwt } from '../src/api/auth';

const KEY = 'jwt-test-key-0123456789abcdef0123';
const ENV = { API_JWT_SECRET: KEY, ADMIN_CHAT_ID: '111', WEB_PORT: '3100' } as unknown as NodeJS.ProcessEnv;
const NOW = 1_800_000_000;

describe('F8-28 dashboard token', () => {
    it('issues a verifiable token for an admin without a login secret', () => {
        const r = issueDashboardToken(111, ENV, NOW);
        expect(r.ok).toBe(true);
        if (r.ok) expect(verifyJwt(r.token, KEY, NOW + 10)?.sub).toBe('111');
    });

    it('refuses non-admins and a missing JWT secret', () => {
        expect(issueDashboardToken(222, ENV, NOW)).toEqual({ ok: false, error: 'User is not an admin' });
        expect(issueDashboardToken(111, { ADMIN_CHAT_ID: '111' } as unknown as NodeJS.ProcessEnv, NOW)).toEqual({
            ok: false,
            error: 'API_JWT_SECRET is not set',
        });
    });

    it('puts the token in the URL fragment, defaulting to the local web port', () => {
        expect(dashboardUrl('a.b.c', ENV)).toBe('http://localhost:3100/dashboard/#token=a.b.c');
        expect(dashboardUrl('t', { ...ENV, WEB_DASHBOARD_URL: 'https://bot.example/dashboard' } as NodeJS.ProcessEnv)).toBe(
            'https://bot.example/dashboard/#token=t'
        );
    });
});

describe('F8-3 trade view for the dashboard', () => {
    it('carries times, quantity, profit percent and strategy', () => {
        const view = toTradeView(
            {
                id: 't1', symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100, exitPrice: 110, quantity: 2,
                leverage: 1, profit: 20, profitPct: 10, strategyName: 'TrendBreakoutStrategy', status: 'CLOSED',
                entryTime: new Date('2026-12-01T00:00:00Z'), exitTime: new Date('2026-12-02T00:00:00Z'),
            },
            Date.UTC(2026, 11, 5)
        );
        expect(view).toMatchObject({
            quantity: 2,
            profitPct: 10,
            strategyName: 'TrendBreakoutStrategy',
            entryTime: '2026-12-01T00:00:00.000Z',
            exitTime: '2026-12-02T00:00:00.000Z',
        });
    });
});

describe('GET /api/live/status', () => {
    let server: Server;
    let base: string;
    const previousKey = process.env.API_JWT_SECRET;

    beforeAll(async () => {
        process.env.API_JWT_SECRET = KEY;
        const app = express();
        app.use('/api', requireJwt);
        app.use('/api', createApiRouter());
        server = app.listen(0);
        await new Promise((r) => server.once('listening', r));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        setLiveStatusProvider(null);
        process.env.API_JWT_SECRET = previousKey;
        await new Promise((r) => server.close(r));
    });

    const auth = () => ({ Authorization: `Bearer ${signJwt('111', KEY).token}` });

    it('needs a token', async () => {
        const res = await fetch(`${base}/api/live/status`);
        expect(res.status).toBe(401);
    });

    it('is 503 until the bot registers a provider', async () => {
        setLiveStatusProvider(null);
        const res = await fetch(`${base}/api/live/status`, { headers: auth() });
        expect(res.status).toBe(503);
    });

    it('passes the token user id to the provider and returns its view', async () => {
        const seen: string[] = [];
        const view: LiveStatusView = {
            telegramBot: 'example_bot',
            strategy: { name: 'TrendBreakoutStrategy', timeframe: '4h', exitPolicy: 'SL 10%' },
            session: { active: true, symbol: 'BTCUSDT', startedAt: '2026-12-20T00:00:00.000Z' },
            halt: null,
            limits: { maxDailyLossPct: 0.05, maxDrawdownPct: 0.15 },
            qualification: null,
        };
        setLiveStatusProvider(async (id) => {
            seen.push(id);
            return view;
        });
        const res = await fetch(`${base}/api/live/status`, { headers: auth() });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(view);
        expect(seen).toEqual(['111']);
    });

    it('hides provider errors behind a generic 500', async () => {
        setLiveStatusProvider(async () => {
            throw new Error('db exploded with secret detail');
        });
        const res = await fetch(`${base}/api/live/status`, { headers: auth() });
        expect(res.status).toBe(500);
        expect(JSON.stringify(await res.json())).not.toContain('secret');
    });
});
