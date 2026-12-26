/**
 * F8-1..F8-6: REST API router for /api/*.
 *
 * Pure helpers are exported so they can be unit-tested without a database or network.
 * webServer.ts mounts requireJwt (F8-9) in front of this router, so every route
 * here needs a valid Bearer token; res.locals.userId holds the token's user id.
 */
import { Router, Request, Response } from 'express';
import { getPrisma } from '../services/databaseService';
import { binanceOrderService } from '../services/binanceOrderService';
import { PublicCryptoService } from '../services/publicCryptoService';
import BotStateManager from '../services/botStateManager';
import { logger } from '../utils/logger';
import { toMlView, toSentimentView } from '../services/analysisViews';
import { BacktestJobQueue, parseBacktestRequest } from '../services/backtestJobs';

export interface ListQuery {
    status?: 'OPEN' | 'CLOSED';
    symbol?: string;
    /** Close time, inclusive. */
    from?: Date;
    /** Close time, exclusive. */
    to?: Date;
    result?: 'win' | 'loss';
    limit: number;
    offset: number;
}

export interface TradeRow {
    id: string;
    symbol: string;
    side: string;
    entryPrice: number;
    exitPrice: number | null;
    quantity: number;
    leverage: number;
    profit: number | null;
    status: string;
    entryTime: Date;
    exitTime: Date | null;
    profitPct?: number | null;
    strategyName?: string | null;
}

export interface TradeView {
    id: string;
    symbol: string;
    side: string;
    entryPrice: number;
    exitPrice: number | null;
    quantity: number;
    profit: number | null;
    profitPct: number | null;
    strategyName: string | null;
    status: string;
    entryTime: string; // ISO
    exitTime: string | null; // ISO
    duration: number; // milliseconds from entry to exit, or to now while open
}

export interface PerformanceSummary {
    closedTrades: number;
    equityCurve: Array<{ time: string; equity: number }>;
    sharpeRatio: number | null; // per-trade, not annualised
    sortinoRatio: number | null; // per-trade, not annualised; null when no trade lost
    /** Annualised profit / max drawdown, both in quote currency; null below 30 days of history or without a drawdown. */
    calmarRatio: number | null;
    /** Closed profit per UTC month, oldest first; months without a closed trade are left out. */
    monthlyReturns: Array<{ month: string; profit: number; trades: number }>;
    maxDrawdown: number; // quote currency, peak to trough of the equity curve
    maxDrawdownPct: number | null;
    totalReturn: number; // sum of closed-trade profit
    winRate: number | null; // fraction 0..1
    profitFactor: number | null; // gross profit / gross loss; null when there is no loss
}

/** Annualising a shorter history would turn a few days of luck into a huge ratio. */
const MIN_CALMAR_DAYS = 30;
const DAY_MS = 86_400_000;

const DEFAULT_TRADE_LIMIT = 50;
const MAX_TRADE_LIMIT = 200;
const DEFAULT_BACKTEST_LIMIT = 20;
const MAX_BACKTEST_LIMIT = 100;
const DEFAULT_SIGNAL_LIMIT = 20;
const MAX_SIGNAL_LIMIT = 50; // BotStateManager keeps at most 50 signals

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
    const n = Number.parseInt(String(raw ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/** An ISO date (UTC midnight) or date-time. Undefined when absent, null when it is not one. */
function parseIsoDate(value: unknown): Date | null | undefined {
    if (value === undefined || value === '') return undefined;
    const raw = String(value);
    if (!/^\d{4}-\d{2}-\d{2}(T.*)?$/.test(raw)) return null;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date;
}

/** Prisma filter for the trade list. Date and result filters only match trades that have closed. */
export function tradeWhere(q: ListQuery) {
    return {
        ...(q.status ? { status: q.status } : {}),
        ...(q.symbol ? { symbol: q.symbol } : {}),
        ...(q.from || q.to ? { exitTime: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } } : {}),
        ...(q.result ? { status: 'CLOSED', profit: q.result === 'win' ? { gt: 0 } : { lt: 0 } } : {}),
    };
}

/**
 * Parses ?status=open|closed&symbol=X&from=ISO&to=ISO&result=win|loss&limit=N&offset=N.
 * Returns an error string for a bad status, date or result.
 */
export function parseTradeQuery(query: Record<string, unknown>): ListQuery | { error: string } {
    const rawStatus = query.status === undefined ? '' : String(query.status).trim().toLowerCase();
    if (rawStatus !== '' && rawStatus !== 'open' && rawStatus !== 'closed') {
        return { error: 'status must be open or closed' };
    }
    const symbol = query.symbol === undefined ? undefined : String(query.symbol).trim().toUpperCase() || undefined;
    const from = parseIsoDate(query.from);
    const to = parseIsoDate(query.to);
    if (from === null || to === null) return { error: 'from and to must be ISO dates, for example 2026-12-01' };
    if (from && to && from >= to) return { error: 'from must be before to' };
    const result = query.result === undefined ? '' : String(query.result).trim().toLowerCase();
    if (result !== '' && result !== 'win' && result !== 'loss') return { error: 'result must be win or loss' };
    if (result !== '' && rawStatus === 'open') return { error: 'result only applies to closed trades' };
    return {
        status: rawStatus === '' ? undefined : (rawStatus.toUpperCase() as 'OPEN' | 'CLOSED'),
        symbol,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(result ? { result: result as 'win' | 'loss' } : {}),
        limit: clampInt(query.limit, DEFAULT_TRADE_LIMIT, 1, MAX_TRADE_LIMIT),
        offset: clampInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    };
}

export function toTradeView(trade: TradeRow, now: number = Date.now()): TradeView {
    const end = trade.exitTime ? new Date(trade.exitTime).getTime() : now;
    return {
        id: trade.id,
        symbol: trade.symbol,
        side: trade.side,
        entryPrice: trade.entryPrice,
        exitPrice: trade.exitPrice,
        quantity: trade.quantity,
        profit: trade.profit,
        profitPct: trade.profitPct ?? null,
        strategyName: trade.strategyName ?? null,
        status: trade.status,
        entryTime: new Date(trade.entryTime).toISOString(),
        exitTime: trade.exitTime ? new Date(trade.exitTime).toISOString() : null,
        duration: Math.max(0, end - new Date(trade.entryTime).getTime()),
    };
}

/** Builds the performance summary from closed trades. Input order does not matter. */
export function computePerformance(
    closed: Array<{ profit: number | null; profitPct: number | null; entryTime?: Date; exitTime: Date | null }>
): PerformanceSummary {
    const trades = closed
        .filter((t) => t.exitTime && t.profit !== null && Number.isFinite(t.profit))
        .sort((a, b) => new Date(a.exitTime!).getTime() - new Date(b.exitTime!).getTime());

    const equityCurve: Array<{ time: string; equity: number }> = [];
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    let maxDrawdownPct: number | null = null;
    let grossProfit = 0;
    let grossLoss = 0;
    let wins = 0;
    const months = new Map<string, { profit: number; trades: number }>();

    for (const t of trades) {
        const profit = t.profit as number;
        equity += profit;
        equityCurve.push({ time: new Date(t.exitTime!).toISOString(), equity });
        const monthKey = new Date(t.exitTime!).toISOString().slice(0, 7);
        const month = months.get(monthKey) ?? { profit: 0, trades: 0 };
        months.set(monthKey, { profit: month.profit + profit, trades: month.trades + 1 });
        if (equity > peak) peak = equity;
        const drawdown = peak - equity;
        if (drawdown > maxDrawdown) {
            maxDrawdown = drawdown;
            maxDrawdownPct = peak > 0 ? (drawdown / peak) * 100 : null;
        }
        if (profit > 0) {
            wins++;
            grossProfit += profit;
        } else if (profit < 0) {
            grossLoss += -profit;
        }
    }

    const returns = trades
        .map((t) => t.profitPct)
        .filter((p): p is number => p !== null && Number.isFinite(p))
        .map((p) => p / 100);
    let sharpeRatio: number | null = null;
    let sortinoRatio: number | null = null;
    if (returns.length >= 2) {
        const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
        const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
        const std = Math.sqrt(variance);
        sharpeRatio = std > 0 ? mean / std : null;
        // Same definition as BacktestEngine: every trade counts, gains contribute 0.
        const downside = Math.sqrt(returns.reduce((s, r) => s + Math.min(r, 0) ** 2, 0) / returns.length);
        sortinoRatio = downside > 0 ? mean / downside : null;
    }

    let calmarRatio: number | null = null;
    if (trades.length > 0 && maxDrawdown > 0) {
        const last = trades[trades.length - 1];
        const starts = trades.map((t) => new Date(t.entryTime ?? t.exitTime!).getTime());
        const start = starts.reduce((a, b) => Math.min(a, b));
        const days = (new Date(last.exitTime!).getTime() - start) / DAY_MS;
        if (days >= MIN_CALMAR_DAYS) calmarRatio = (equity * (365 / days)) / maxDrawdown;
    }

    return {
        closedTrades: trades.length,
        equityCurve,
        sharpeRatio,
        sortinoRatio,
        calmarRatio,
        monthlyReturns: [...months].map(([month, m]) => ({ month, ...m })),
        maxDrawdown,
        maxDrawdownPct,
        totalReturn: equity,
        winRate: trades.length > 0 ? wins / trades.length : null,
        profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    };
}

export interface PositionView {
    id: string;
    symbol: string;
    side: string;
    entryPrice: number;
    quantity: number;
    leverage: number;
    strategyName: string | null;
    stopLoss: number | null;
    takeProfit: number | null;
    entryTime: string; // ISO
    currentPrice: number | null;
    unrealizedPnL: number | null;
}

/** Long gains when price rises, short gains when price falls. Null when the price is unknown. */
export function unrealizedPnl(side: string, entryPrice: number, quantity: number, currentPrice: number | null): number | null {
    if (currentPrice === null || !Number.isFinite(currentPrice)) return null;
    const move = side.toUpperCase() === 'SHORT' ? entryPrice - currentPrice : currentPrice - entryPrice;
    return move * quantity;
}

/** Sums USDT free and locked balances. Other assets are ignored in these totals. */
export function summarizeUsdt(balances: Array<{ asset: string; free: string; locked: string }>): {
    totalBalance: number;
    availableBalance: number;
} {
    const usdt = balances.find((b) => b.asset.toUpperCase() === 'USDT');
    const free = usdt ? Number(usdt.free) : 0;
    const locked = usdt ? Number(usdt.locked) : 0;
    return { totalBalance: free + locked, availableBalance: free };
}

const market = new PublicCryptoService();
const stateManager = BotStateManager.getInstance();

async function currentPriceFor(symbol: string): Promise<number | null> {
    try {
        const ticker = await market.get24hrTicker(symbol);
        const price = Number(ticker?.lastPrice);
        return Number.isFinite(price) ? price : null;
    } catch {
        return null;
    }
}

const CANDLE_INTERVALS = ['15m', '1h', '4h', '1d'];
const MAX_CANDLES = 200;

/** Parses ?symbol=X&interval=1h&limit=N. Returns an error string for a bad symbol or interval. */
export function parseCandleQuery(query: Record<string, unknown>): { symbol: string; interval: string; limit: number } | { error: string } {
    const symbol = String(query.symbol ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{5,20}$/.test(symbol)) return { error: 'symbol must be 5-20 letters or digits, for example BTCUSDT' };
    const interval = query.interval === undefined ? '1h' : String(query.interval);
    if (!CANDLE_INTERVALS.includes(interval)) return { error: `interval must be one of ${CANDLE_INTERVALS.join(', ')}` };
    return { symbol, interval, limit: clampInt(query.limit, 48, 2, MAX_CANDLES) };
}

function parseJsonOrNull(raw: string | null): unknown {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/** Live trading status for the dashboard. The bot registers the provider at startup. */
export interface LiveStatusView {
    /** Bot username for t.me links; null until Telegram is connected. */
    telegramBot: string | null;
    strategy: { name: string; timeframe: string; exitPolicy: string };
    session: { active: boolean; symbol: string | null; startedAt: string | null };
    halt: { reason: string; detail?: string; at: string; until: string | null } | null;
    limits: { maxDailyLossPct: number; maxDrawdownPct: number };
    qualification: {
        required: boolean;
        symbol: string;
        qualified: boolean;
        bypassed: boolean;
        checkedAt: string;
        lookbackDays: number;
        metrics: { trades: number; profitFactor: number; maxDrawdownPct: number; profitPct: number; winRatePct: number } | null;
        failures: string[];
    } | null;
}

export type LiveStatusProvider = (telegramUserId: string) => Promise<LiveStatusView>;

let liveStatusProvider: LiveStatusProvider | null = null;

export function setLiveStatusProvider(provider: LiveStatusProvider | null): void {
    liveStatusProvider = provider;
}

let backtestJobs: BacktestJobQueue | null = null;

/** The bot registers the queue at startup; it owns the live strategy the jobs run. */
export function setBacktestJobQueue(queue: BacktestJobQueue | null): void {
    backtestJobs = queue;
}

function fail(res: Response, error: unknown, label: string): void {
    logger.error(`[api] ${label} failed: ${(error as Error)?.message ?? error}`);
    res.status(500).json({ error: 'An internal server error occurred' });
}

export function createApiRouter(): Router {
    const router = Router();

    // F8-2: GET /api/portfolio
    router.get('/portfolio', async (_req: Request, res: Response) => {
        try {
            const openRows = await getPrisma().trade.findMany({ where: { status: 'OPEN' } });
            const positions: PositionView[] = await Promise.all(
                openRows.map(async (t) => {
                    const currentPrice = await currentPriceFor(t.symbol);
                    return {
                        id: t.id,
                        symbol: t.symbol,
                        side: t.side,
                        entryPrice: t.entryPrice,
                        quantity: t.quantity,
                        leverage: t.leverage,
                        strategyName: t.strategyName ?? null,
                        stopLoss: t.stopLoss ?? null,
                        takeProfit: t.takeProfit ?? null,
                        entryTime: t.entryTime.toISOString(),
                        currentPrice,
                        unrealizedPnL: unrealizedPnl(t.side, t.entryPrice, t.quantity, currentPrice),
                    };
                })
            );

            let totals: { totalBalance: number | null; availableBalance: number | null } = {
                totalBalance: null,
                availableBalance: null,
            };
            let balanceSource = 'unavailable';
            if (binanceOrderService.isConfigured()) {
                try {
                    const balances = await binanceOrderService.getAccountBalance();
                    totals = summarizeUsdt(balances);
                    balanceSource = 'binance';
                } catch (error) {
                    logger.warn(`[api] portfolio balance unavailable: ${(error as Error).message}`);
                }
            }

            const pnlKnown = positions.every((p) => p.unrealizedPnL !== null);
            res.json({
                ...totals,
                balanceSource,
                openPositions: positions,
                unrealizedPnL: pnlKnown ? positions.reduce((s, p) => s + (p.unrealizedPnL ?? 0), 0) : null,
                marginUsed: openRows.reduce((s, t) => s + (t.entryPrice * t.quantity) / (t.leverage || 1), 0),
            });
        } catch (error) {
            fail(res, error, 'GET /portfolio');
        }
    });

    // F8-3: GET /api/trades?status=open|closed&symbol=X&limit=N&offset=N
    router.get('/trades', async (req: Request, res: Response) => {
        const parsed = parseTradeQuery(req.query as Record<string, unknown>);
        if ('error' in parsed) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        try {
            const rows = await getPrisma().trade.findMany({
                where: tradeWhere(parsed),
                orderBy: { entryTime: 'desc' },
                skip: parsed.offset,
                take: parsed.limit,
            });
            const now = Date.now();
            res.json(rows.map((r) => toTradeView(r as TradeRow, now)));
        } catch (error) {
            fail(res, error, 'GET /trades');
        }
    });

    // F8-4: GET /api/performance
    router.get('/performance', async (_req: Request, res: Response) => {
        try {
            const closed = await getPrisma().trade.findMany({
                where: { status: 'CLOSED' },
                select: { profit: true, profitPct: true, entryTime: true, exitTime: true },
            });
            res.json(computePerformance(closed));
        } catch (error) {
            fail(res, error, 'GET /performance');
        }
    });

    // F8-5: GET /api/backtest/results?strategy=X&limit=N
    router.get('/backtest/results', async (req: Request, res: Response) => {
        const strategy = req.query.strategy === undefined ? undefined : String(req.query.strategy).trim();
        const limit = clampInt(req.query.limit, DEFAULT_BACKTEST_LIMIT, 1, MAX_BACKTEST_LIMIT);
        try {
            const rows = await getPrisma().backtestResult.findMany({
                where: strategy ? { strategyName: strategy } : undefined,
                orderBy: { createdAt: 'desc' },
                take: limit,
            });
            res.json(
                rows.map((r) => ({
                    strategy: r.strategyName,
                    symbol: r.symbol,
                    timeframe: r.timeframe,
                    period: { start: r.startDate, end: r.endDate },
                    totalTrades: r.totalTrades,
                    winRate: r.winRate,
                    roi: r.totalProfitPct,
                    sharpe: r.sharpeRatio,
                    maxDrawdown: r.maxDrawdownPct,
                    params: parseJsonOrNull(r.parameters),
                    createdAt: r.createdAt,
                }))
            );
        } catch (error) {
            fail(res, error, 'GET /backtest/results');
        }
    });

    // F8-6: GET /api/signals?limit=N (from the in-memory signal log; AgentAnalysisLog is Fase 7)
    router.get('/signals', (req: Request, res: Response) => {
        const limit = clampInt(req.query.limit, DEFAULT_SIGNAL_LIMIT, 1, MAX_SIGNAL_LIMIT);
        try {
            res.json(
                stateManager.getSignals(limit).map((s) => ({
                    timestamp: s.timestamp,
                    symbol: s.symbol,
                    action: s.action,
                    price: s.price,
                    confidence: s.confidence, // fraction 0..1
                    reasoning: null,
                }))
            );
        } catch (error) {
            fail(res, error, 'GET /signals');
        }
    });

    // F8-22: POST /api/backtest/run {symbol, days} -> 202 with the queued job
    router.post('/backtest/run', (req: Request, res: Response) => {
        if (!backtestJobs) {
            res.status(503).json({ error: 'Backtests are not available yet' });
            return;
        }
        const parsed = parseBacktestRequest(req.body);
        if ('error' in parsed) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        const submitted = backtestJobs.submit(parsed);
        if (!submitted.ok) {
            res.status(429).json({ error: submitted.error });
            return;
        }
        res.status(202).json(submitted.job);
    });

    // F8-22: GET /api/backtest/status?jobId=X
    router.get('/backtest/status', (req: Request, res: Response) => {
        if (!backtestJobs) {
            res.status(503).json({ error: 'Backtests are not available yet' });
            return;
        }
        const job = backtestJobs.get(String(req.query.jobId ?? ''));
        if (!job) {
            res.status(404).json({ error: 'Unknown job. Jobs are kept in memory and reset when the bot restarts.' });
            return;
        }
        res.json(job);
    });

    // F8-22: GET /api/backtest/jobs (most recent first, without equity curves)
    router.get('/backtest/jobs', (_req: Request, res: Response) => {
        if (!backtestJobs) {
            res.json([]);
            return;
        }
        res.json(backtestJobs.list().map((j) => ({ ...j, summary: j.summary ? { ...j.summary, equityCurve: [] } : null })));
    });

    // F8-17: GET /api/market/candles?symbol=X&interval=1h&limit=48 (closing prices of finished candles, oldest first)
    router.get('/market/candles', async (req: Request, res: Response) => {
        const parsed = parseCandleQuery(req.query as Record<string, unknown>);
        if ('error' in parsed) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        try {
            const rows = await market.getCandlestickData(parsed.symbol, parsed.interval, parsed.limit);
            res.json(rows.map((r) => ({ time: Number(r[0]), close: Number(r[4]) })));
        } catch (error) {
            if (error instanceof Error && error.message.startsWith('Invalid symbol')) {
                res.status(404).json({ error: `Binance does not list ${parsed.symbol}` });
                return;
            }
            fail(res, error, 'GET /market/candles');
        }
    });

    // F8-19: GET /api/analysis/sentiment?symbol=X (the news the bot collected last; fetches nothing itself)
    router.get('/analysis/sentiment', async (req: Request, res: Response) => {
        const symbol = String(req.query.symbol ?? 'BTCUSDT').toUpperCase();
        if (!/^[A-Z0-9]{5,20}$/.test(symbol)) {
            res.status(400).json({ error: 'symbol must be 5-20 letters or digits, for example BTCUSDT' });
            return;
        }
        try {
            const news = getPrisma().newsArticle;
            const last = await news.findFirst({ where: { symbol }, orderBy: { fetchedAt: 'desc' } });
            // Every article of one collection run carries the same fetchedAt.
            const rows = last ? await news.findMany({ where: { symbol, fetchedAt: last.fetchedAt } }) : [];
            res.json(toSentimentView(symbol, last?.fetchedAt ?? null, rows));
        } catch (error) {
            fail(res, error, 'GET /analysis/sentiment');
        }
    });

    // F8-19: GET /api/analysis/ml (accuracy of the checked ML predictions)
    router.get('/analysis/ml', async (_req: Request, res: Response) => {
        try {
            const prediction = getPrisma().prediction;
            const [rows, pending] = await Promise.all([
                prediction.findMany({
                    where: { wasCorrect: { not: null } },
                    orderBy: { predictionTime: 'desc' },
                    select: { predictedDirection: true, actualDirection: true, wasCorrect: true, confidence: true },
                }),
                prediction.count({ where: { wasCorrect: null } }),
            ]);
            res.json(toMlView(rows, pending));
        } catch (error) {
            fail(res, error, 'GET /analysis/ml');
        }
    });

    // F8 dashboard: GET /api/live/status (strategy, session, halt, qualification)
    router.get('/live/status', async (_req: Request, res: Response) => {
        if (!liveStatusProvider) {
            res.status(503).json({ error: 'Live status is not available yet' });
            return;
        }
        try {
            res.json(await liveStatusProvider(String(res.locals.userId ?? '')));
        } catch (error) {
            fail(res, error, 'GET /live/status');
        }
    });

    return router;
}
