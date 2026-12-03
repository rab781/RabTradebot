/**
 * F8-1..F8-6: REST API router for /api/*.
 *
 * Pure helpers are exported so they can be unit-tested without a database or network.
 * Auth (F8-9) is not part of this router yet, so these routes are as open as the
 * existing /api/* routes in webServer.ts.
 */
import { Router, Request, Response } from 'express';
import { getPrisma } from '../services/databaseService';
import { binanceOrderService } from '../services/binanceOrderService';
import { PublicCryptoService } from '../services/publicCryptoService';
import BotStateManager from '../services/botStateManager';
import { logger } from '../utils/logger';

export interface ListQuery {
    status?: 'OPEN' | 'CLOSED';
    symbol?: string;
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
}

export interface TradeView {
    id: string;
    symbol: string;
    side: string;
    entryPrice: number;
    exitPrice: number | null;
    profit: number | null;
    status: string;
    duration: number; // milliseconds from entry to exit, or to now while open
}

export interface PerformanceSummary {
    closedTrades: number;
    equityCurve: Array<{ time: string; equity: number }>;
    sharpeRatio: number | null; // per-trade, not annualised
    maxDrawdown: number; // quote currency, peak to trough of the equity curve
    maxDrawdownPct: number | null;
    totalReturn: number; // sum of closed-trade profit
    winRate: number | null; // fraction 0..1
    profitFactor: number | null; // gross profit / gross loss; null when there is no loss
}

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

/** Parses ?status=open|closed&symbol=X&limit=N&offset=N. Returns an error string for a bad status. */
export function parseTradeQuery(query: Record<string, unknown>): ListQuery | { error: string } {
    const rawStatus = query.status === undefined ? '' : String(query.status).trim().toLowerCase();
    if (rawStatus !== '' && rawStatus !== 'open' && rawStatus !== 'closed') {
        return { error: 'status must be open or closed' };
    }
    const symbol = query.symbol === undefined ? undefined : String(query.symbol).trim().toUpperCase() || undefined;
    return {
        status: rawStatus === '' ? undefined : (rawStatus.toUpperCase() as 'OPEN' | 'CLOSED'),
        symbol,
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
        profit: trade.profit,
        status: trade.status,
        duration: Math.max(0, end - new Date(trade.entryTime).getTime()),
    };
}

/** Builds the performance summary from closed trades. Input order does not matter. */
export function computePerformance(
    closed: Array<{ profit: number | null; profitPct: number | null; exitTime: Date | null }>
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

    for (const t of trades) {
        const profit = t.profit as number;
        equity += profit;
        equityCurve.push({ time: new Date(t.exitTime!).toISOString(), equity });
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
    if (returns.length >= 2) {
        const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
        const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
        const std = Math.sqrt(variance);
        sharpeRatio = std > 0 ? mean / std : null;
    }

    return {
        closedTrades: trades.length,
        equityCurve,
        sharpeRatio,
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

function parseJsonOrNull(raw: string | null): unknown {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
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
                where: {
                    ...(parsed.status ? { status: parsed.status } : {}),
                    ...(parsed.symbol ? { symbol: parsed.symbol } : {}),
                },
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
                select: { profit: true, profitPct: true, exitTime: true },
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
                    confidence: s.confidence,
                    reasoning: null,
                }))
            );
        } catch (error) {
            fail(res, error, 'GET /signals');
        }
    });

    return router;
}
