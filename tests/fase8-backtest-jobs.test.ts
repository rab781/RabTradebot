import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import {
    BacktestJobQueue,
    BacktestJobRunner,
    BacktestJobSummary,
    equityFromTrades,
    parseBacktestRequest,
} from '../src/services/backtestJobs';
import { createApiRouter, setBacktestJobQueue } from '../src/api/apiRouter';
import { requireJwt, signJwt } from '../src/api/auth';

const SUMMARY: BacktestJobSummary = {
    strategy: 'TrendBreakoutStrategy',
    timeframe: '4h',
    startDate: '2025-01-01T00:00:00.000Z',
    endDate: '2025-02-01T00:00:00.000Z',
    totalTrades: 3,
    winRate: 66.7,
    profitFactor: 2,
    totalProfit: 12,
    totalProfitPct: 1.2,
    maxDrawdownPct: 0.5,
    sharpeRatio: 0.3,
    startingBalance: 1000,
    finalBalance: 1012,
    equityCurve: [{ time: '2025-01-10T00:00:00.000Z', equity: 1012 }],
};

/** A runner whose jobs finish only when the test says so. */
function controlledRunner() {
    const pending: Array<{ symbol: string; resolve: (s: BacktestJobSummary) => void; reject: (e: Error) => void; report: (p: 'downloading' | 'backtesting' | 'saving') => void }> = [];
    const runner: BacktestJobRunner = (req, report) =>
        new Promise((resolve, reject) => pending.push({ symbol: req.symbol, resolve, reject, report }));
    return { runner, pending };
}

const tick = () => new Promise((r) => setImmediate(r));

function submitOk(q: BacktestJobQueue, symbol: string) {
    const r = q.submit({ symbol, days: 30 });
    if (!r.ok) throw new Error(r.error);
    return r.job;
}

describe('F8-22 parseBacktestRequest', () => {
    it('normalises the symbol and accepts days as number or string', () => {
        expect(parseBacktestRequest({ symbol: ' btcusdt ', days: 30 })).toEqual({ symbol: 'BTCUSDT', days: 30 });
        expect(parseBacktestRequest({ symbol: 'ETHUSDT', days: '1460' })).toEqual({ symbol: 'ETHUSDT', days: 1460 });
    });

    it('rejects bad symbols and days outside 7..1460', () => {
        expect(parseBacktestRequest({ symbol: 'BTC/USDT', days: 30 })).toHaveProperty('error');
        expect(parseBacktestRequest({ symbol: 'BTCUSDT', days: 6 })).toHaveProperty('error');
        expect(parseBacktestRequest({ symbol: 'BTCUSDT', days: 1461 })).toHaveProperty('error');
        expect(parseBacktestRequest({ symbol: 'BTCUSDT', days: 30.5 })).toHaveProperty('error');
        expect(parseBacktestRequest(undefined)).toHaveProperty('error');
    });
});

describe('F8-22 BacktestJobQueue', () => {
    it('runs one job at a time, in order, reporting phases and queue positions', async () => {
        const { runner, pending } = controlledRunner();
        const q = new BacktestJobQueue(runner);
        const a = submitOk(q, 'BTCUSDT');
        const b = submitOk(q, 'ETHUSDT');

        await tick();
        expect(pending.map((p) => p.symbol)).toEqual(['BTCUSDT']);
        expect(q.get(a.id)?.phase).toBe('downloading');
        expect(q.get(b.id)).toMatchObject({ phase: 'queued', position: 1 });

        pending[0].report('backtesting');
        expect(q.get(a.id)?.phase).toBe('backtesting');

        pending[0].resolve(SUMMARY);
        await tick();
        await tick();
        expect(q.get(a.id)).toMatchObject({ phase: 'done', error: null });
        expect(q.get(a.id)?.summary?.finalBalance).toBe(1012);
        expect(q.get(a.id)?.finishedAt).not.toBeNull();
        expect(pending.map((p) => p.symbol)).toEqual(['BTCUSDT', 'ETHUSDT']);
        expect(q.get(b.id)).toMatchObject({ phase: 'downloading', position: 0 });
    });

    it('records a failure and moves on to the next job', async () => {
        const { runner, pending } = controlledRunner();
        const q = new BacktestJobQueue(runner);
        const a = submitOk(q, 'BTCUSDT');
        const b = submitOk(q, 'ETHUSDT');
        await tick();
        pending[0].reject(new Error('Insufficient historical data'));
        await tick();
        await tick();
        expect(q.get(a.id)).toMatchObject({ phase: 'failed', error: 'Insufficient historical data', summary: null });
        expect(q.get(b.id)?.phase).toBe('downloading');
    });

    it('refuses new jobs once the waiting list is full', async () => {
        const { runner } = controlledRunner();
        const q = new BacktestJobQueue(runner, { maxQueued: 2 });
        q.submit({ symbol: 'BTCUSDT', days: 30 }); // starts running
        q.submit({ symbol: 'ETHUSDT', days: 30 });
        q.submit({ symbol: 'SOLUSDT', days: 30 });
        expect(q.submit({ symbol: 'XRPUSDT', days: 30 })).toMatchObject({ ok: false });
    });

    it('keeps only the newest finished jobs', async () => {
        const runner: BacktestJobRunner = async () => SUMMARY;
        const q = new BacktestJobQueue(runner, { keepFinished: 2 });
        const ids: string[] = [];
        for (const s of ['AAAAAA', 'BBBBBB', 'CCCCCC']) {
            ids.push(submitOk(q, s).id);
            for (let i = 0; i < 4; i++) await tick();
        }
        expect(q.get(ids[0])).toBeNull();
        expect(q.list().map((j) => j.symbol)).toEqual(['CCCCCC', 'BBBBBB']);
    });

    it('hands out copies, so callers cannot change job state', async () => {
        const runner: BacktestJobRunner = async () => SUMMARY;
        const q = new BacktestJobQueue(runner);
        const job = submitOk(q, 'BTCUSDT');
        for (let i = 0; i < 4; i++) await tick();
        q.get(job.id)!.summary!.equityCurve.push({ time: 'x', equity: 0 });
        expect(q.get(job.id)!.summary!.equityCurve).toHaveLength(1);
    });
});

describe('F8-22 equityFromTrades', () => {
    it('adds closed-trade profit in close order from the starting balance', () => {
        const curve = equityFromTrades(
            [
                { closeDate: new Date('2025-01-03T00:00:00Z'), profit: -5 },
                { closeDate: new Date('2025-01-01T00:00:00Z'), profit: 10 },
                { profit: 99 }, // still open: no close date
            ],
            1000
        );
        expect(curve).toEqual([
            { time: '2025-01-01T00:00:00.000Z', equity: 1010 },
            { time: '2025-01-03T00:00:00.000Z', equity: 1005 },
        ]);
    });
});

describe('F8-22 backtest routes', () => {
    const KEY = 'jwt-test-key-0123456789abcdef0123';
    let server: Server;
    let base: string;
    const previousKey = process.env.API_JWT_SECRET;
    const auth = () => ({ Authorization: `Bearer ${signJwt('111', KEY).token}`, 'Content-Type': 'application/json' });

    beforeAll(async () => {
        process.env.API_JWT_SECRET = KEY;
        const app = express();
        app.use(express.json());
        app.use('/api', requireJwt);
        app.use('/api', createApiRouter());
        server = app.listen(0);
        await new Promise((r) => server.once('listening', r));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        setBacktestJobQueue(null);
        process.env.API_JWT_SECRET = previousKey;
        await new Promise((r) => server.close(r));
    });

    it('is 503 before the bot registers a queue', async () => {
        setBacktestJobQueue(null);
        const res = await fetch(`${base}/api/backtest/run`, { method: 'POST', headers: auth(), body: '{"symbol":"BTCUSDT","days":30}' });
        expect(res.status).toBe(503);
    });

    it('validates, queues, and reports status', async () => {
        setBacktestJobQueue(new BacktestJobQueue(async () => SUMMARY));

        const bad = await fetch(`${base}/api/backtest/run`, { method: 'POST', headers: auth(), body: '{"symbol":"BTCUSDT","days":3}' });
        expect(bad.status).toBe(400);

        const ok = await fetch(`${base}/api/backtest/run`, { method: 'POST', headers: auth(), body: '{"symbol":"btcusdt","days":90}' });
        expect(ok.status).toBe(202);
        const job = await ok.json();
        expect(job).toMatchObject({ symbol: 'BTCUSDT', days: 90 });

        for (let i = 0; i < 4; i++) await tick();
        const status = await fetch(`${base}/api/backtest/status?jobId=${job.id}`, { headers: auth() });
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({ phase: 'done', summary: { finalBalance: 1012 } });

        const missing = await fetch(`${base}/api/backtest/status?jobId=nope`, { headers: auth() });
        expect(missing.status).toBe(404);

        const jobs = await (await fetch(`${base}/api/backtest/jobs`, { headers: auth() })).json();
        expect(jobs[0].summary.equityCurve).toEqual([]);
    });

    it('needs a token to start a backtest', async () => {
        const res = await fetch(`${base}/api/backtest/run`, { method: 'POST', body: '{}' });
        expect(res.status).toBe(401);
    });
});
