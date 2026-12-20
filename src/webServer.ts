import { researchReadService } from './services/researchReadService';
/**
 * Web Server untuk Trading Bot Dashboard
 * Menyediakan REST API dan WebSocket untuk real-time updates
 */

import express, { Request, Response, NextFunction } from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import path from 'path';
import os from 'os';
import BotStateManager from './services/botStateManager';
import { healthMonitor } from './services/healthMonitor';
import { withLogContext } from './utils/logger';
import { tradingApplicationService } from './services/tradingApplicationService';
import { PublicCryptoService } from './services/publicCryptoService';
import { createApiRouter } from './api/apiRouter';
import { login, requireJwt } from './api/auth';
import { attachMarketSocket } from './api/marketSocket';

const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || '0.0.0.0';

const app = express();
const httpServer = createServer(app);

// 🛡️ Sentinel: Restrict CORS origin to prevent unauthorized access (High Priority: Overly permissive CORS)
const allowedOrigins = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin.length > 0)
    : [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
const corsOptions = {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
};

const io = new SocketIOServer(httpServer, {
    cors: corsOptions,
});

const stateManager = BotStateManager.getInstance();

// Middleware

// 🛡️ Sentinel: Add essential security headers manually to avoid external dependencies
app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' })); // 🛡️ Sentinel: Prevent Payload DoS by bounding JSON size
app.use(express.static(path.join(__dirname, '../public')));

// F8-25: the Vite dashboard (src/web, built to dist/web) is served at /dashboard/.
// Resolved from the repo root so it works from dist/ and from ts-node in src/.
// express.static redirects /dashboard to /dashboard/ by itself.
const WEB_DIST = path.resolve(__dirname, '..', 'dist', 'web');
app.use(
    '/dashboard',
    express.static(WEB_DIST, {
        index: 'index.html',
        setHeaders: (res, filePath) => {
            // Hashed assets can be cached; the entry page must always be fresh.
            res.setHeader('Cache-Control', filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable');
        },
    })
);

// 🛡️ Sentinel: Custom manual rate limiter (High Priority: Missing rate limiting)
// Bound Map size to prevent Memory DoS.
const MAX_IPS = 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 100;
const ipRequests = new Map<string, { count: number; resetTime: number }>();

const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [ip, data] of ipRequests.entries()) {
        if (now > data.resetTime) {
            ipRequests.delete(ip);
        }
    }
}, RATE_LIMIT_WINDOW_MS);
cleanupInterval.unref(); // Prevent interval from keeping event loop alive

const rateLimiterMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();

    let requestData = ipRequests.get(ip);
    if (!requestData || now > requestData.resetTime) {
        if (ipRequests.size >= MAX_IPS) {
            // Evict an old entry or clear if too large
            const firstKey = ipRequests.keys().next().value;
            if (firstKey) ipRequests.delete(firstKey);
        }
        requestData = { count: 0, resetTime: now + RATE_LIMIT_WINDOW_MS };
        ipRequests.set(ip, requestData);
    }

    requestData.count++;
    if (requestData.count > MAX_REQUESTS_PER_WINDOW) {
        res.status(429).json({ error: 'Too many requests, please try again later.' });
        return;
    }
    next();
};

app.get('/', (req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '../public/index.html'));
});

// API Routes
app.use('/api', rateLimiterMiddleware);

// F8-9: login issues a 24-hour JWT. This route is registered before the JWT guard, so it stays public.
app.post('/api/auth/token', (req: Request, res: Response) => {
    const result = login(req.body?.userId, req.body?.secret);
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json({
        token: result.token,
        tokenType: 'Bearer',
        expiresAt: new Date(result.expiresAt * 1000).toISOString(),
    });
});

// F8-9: every other /api/* route requires a valid Bearer token.
app.use('/api', requireJwt);

// F8-1: REST routes for portfolio, trades, performance, backtests and signals (src/api/apiRouter.ts).
app.use('/api', createApiRouter());

// Get dashboard data
app.get('/api/dashboard', (req: Request, res: Response) => {
    try {
        const data = stateManager.getDashboardData();
        res.json(data);
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(`Dashboard API error: ${error.message}`);
        res.status(500).json({ error: 'An internal server error occurred' });
    }
});

// Get open trades
app.get('/api/trades/open', (req: Request, res: Response) => {
    try {
        const openTrades = stateManager.getOpenTrades();
        res.json(openTrades);
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(`Open trades API error: ${error.message}`);
        res.status(500).json({ error: 'An internal server error occurred' });
    }
});

// F8-7: 24h ticker from Binance public data (cached for 60 seconds by PublicCryptoService).
const marketTickerSource = new PublicCryptoService();
app.get('/api/market/ticker', async (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2,20}$/.test(symbol)) {
        res.status(400).json({ error: 'symbol query parameter is required, e.g. ?symbol=BTCUSDT' });
        return;
    }
    try {
        const t = await marketTickerSource.get24hrTicker(symbol);
        res.json({
            symbol,
            lastPrice: Number(t.lastPrice),
            priceChangePercent: Number(t.priceChangePercent),
            highPrice: Number(t.highPrice),
            lowPrice: Number(t.lowPrice),
            volume: Number(t.volume),
            quoteVolume: Number(t.quoteVolume),
            fetchedAt: new Date().toISOString(),
            source: 'binance-public',
        });
    } catch (error: any) {
        const message = String(error?.message || '');
        if (message.includes('Invalid symbol')) {
            res.status(404).json({ error: `Unknown symbol: ${symbol}` });
            return;
        }
        withLogContext({ service: 'webServer' }).error(`Market ticker API error: ${message}`);
        res.status(502).json({ error: 'Market data is unavailable right now' });
    }
});

// Get news
app.get('/api/news', (req: Request, res: Response) => {
    try {
        const limit = parseInt(req.query.limit as string) || 20;
        const news = stateManager.getNews(limit);
        res.json(news);
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(`News API error: ${error.message}`);
        res.status(500).json({ error: 'An internal server error occurred' });
    }
});

// Get bot stats
app.get('/api/stats', (req: Request, res: Response) => {
    try {
        const stats = stateManager.getStats();
        res.json(stats);
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(`Stats API error: ${error.message}`);
        res.status(500).json({ error: 'An internal server error occurred' });
    }
});

// WEB1-A: canonical shared, read-only application status.
// This intentionally exposes no mutable trading controls.
app.get('/api/system/status', (req: Request, res: Response) => {
    try {
        res.json(tradingApplicationService.getStatus());
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(
            `System status API error: ${error.message}`,
        );
        res.status(500).json({
            error: 'An internal server error occurred',
        });
    }
});

// WEB1-B: canonical persisted live Spot exposure/reconciliation read model.
app.get('/api/trading/state', async (req: Request, res: Response) => {
    try {
        res.json(
            await tradingApplicationService.getTradingState(),
        );
    } catch (error: any) {
        withLogContext({ service: 'webServer' }).error(
            `Trading state API error: ${error.message}`,
        );
        res.status(500).json({
            error: 'An internal server error occurred',
        });
    }
});

// WEB2-C1: canonical persisted live Spot lifecycle history.
// Read-only. SELL in this projection is a LONG exit; it is never a Spot short.

// WEB3-A1: read-only research catalog / acceptance evidence.
app.get('/api/research/sessions', (_req: Request, res: Response) => {
    try {
        res.json(researchReadService.getSessions());
    } catch {
        res.status(503).json({ error: 'RESEARCH_SESSIONS_UNAVAILABLE' });
    }
});

app.get('/api/research/acceptance', (_req: Request, res: Response) => {
    try {
        res.json(researchReadService.getAcceptance());
    } catch {
        res.status(503).json({ error: 'RESEARCH_ACCEPTANCE_UNAVAILABLE' });
    }
});

app.get('/api/trading/history', async (req: Request, res: Response) => {
    try {
        let limit = 50;
        const rawLimit = req.query.limit;

        if (rawLimit !== undefined) {
            if (
                typeof rawLimit !== 'string' ||
                !/^[0-9]+$/.test(rawLimit)
            ) {
                res.status(400).json({
                    error:
                        'Invalid history limit: expected integer 1..200',
                });
                return;
            }

            limit = Number(rawLimit);

            if (
                !Number.isInteger(limit) ||
                limit < 1 ||
                limit > 200
            ) {
                res.status(400).json({
                    error:
                        'Invalid history limit: expected integer 1..200',
                });
                return;
            }
        }

        res.json(
            await tradingApplicationService
                .getTradingHistory(limit),
        );
    } catch (error: any) {
        const message =
            error instanceof Error
                ? error.message
                : String(error);

        withLogContext({
            service: 'webServer',
        }).error(
            `Trading history API error: ${message}`,
        );

        res.status(500).json({
            error:
                'An internal server error occurred',
        });
    }
});

// WEB1-C2: canonical per-symbol Spot microstructure runtime status.
// Read-only: this endpoint does not start/stop runtimes or mutate trading state.
app.get('/api/trading/microstructure/:symbol', (req: Request, res: Response) => {
    try {
        res.json(
            tradingApplicationService.getMicrostructureState(
                req.params.symbol as string
            ),
        );
    } catch (error: any) {
        const message =
            error instanceof Error
                ? error.message
                : String(error);

        const invalidSymbol =
            message.startsWith(
                'Invalid Spot microstructure symbol:',
            );

        if (invalidSymbol) {
            res.status(400).json({
                error: message,
            });
            return;
        }

        withLogContext({ service: 'webServer' }).error(
            `Microstructure state API error: ${message}`,
        );

        res.status(500).json({
            error: 'An internal server error occurred',
        });
    }
});

// Health check
app.get('/api/health', (req: Request, res: Response) => {
    res.json({
        status: 'OK',
        timestamp: new Date(),
        uptime: process.uptime(),
    });
});

// F6-11: External monitoring endpoint
app.get('/health', (req: Request, res: Response) => {
    const snapshot = healthMonitor.getSnapshot();
    const stats = stateManager.getStats();

    const payload = {
        status: snapshot.overallStatus,
        timestamp: new Date(snapshot.timestamp).toISOString(),
        uptime: snapshot.uptime,
        memoryUsageMb: snapshot.memoryUsageMb,
        requestCount: stats.totalCommands,
        components: snapshot.components,
    };

    const httpCode = snapshot.overallStatus === 'down' ? 503 : 200;
    res.status(httpCode).json(payload);
});

// WebSocket connection
io.on('connection', (socket) => {
    withLogContext({ service: 'webServer' }).info('Client connected to dashboard');

    // Send initial data
    socket.emit('dashboard', stateManager.getDashboardData());

    // Listen to state changes and broadcast
    stateManager.on('trade', (trade: any) => {
        io.emit('trade', trade);
    });

    stateManager.on('signal', (signal: any) => {
        io.emit('signal', signal);
    });

    stateManager.on('news', (news: any) => {
        io.emit('news', news);
    });

    stateManager.on('portfolio', (portfolio: any) => {
        io.emit('portfolio', portfolio);
    });

    socket.on('disconnect', () => {
        withLogContext({ service: 'webServer' }).info('Client disconnected from dashboard');
    });
});

// F8-8: /ws/market price stream for browsers (JWT required, see src/api/marketSocket.ts).
attachMarketSocket(httpServer);

// Start server
export function startWebServer() {
    httpServer.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
            withLogContext({ service: 'webServer', data: { port: PORT, host: HOST } }).warn(
                `Web dashboard not started because ${HOST}:${PORT} is already in use.`
            );
            return;
        }

        withLogContext({ service: 'webServer', data: { port: PORT, host: HOST } }).error(
            `Web server failed to start: ${error.message}`
        );
    });

    httpServer.listen(PORT, HOST, () => {
        const interfaces = os.networkInterfaces();
        const lanIp = Object.values(interfaces)
            .flat()
            .find((iface) => iface && iface.family === 'IPv4' && !iface.internal)?.address;

        withLogContext({ service: 'webServer', data: { port: PORT, host: HOST } }).info(
            `Web Dashboard running at http://localhost:${PORT}`
        );
        if (lanIp) {
            withLogContext({ service: 'webServer', data: { lanIp, port: PORT } }).info(
                `LAN Access: http://${lanIp}:${PORT}`
            );
        }
        withLogContext({ service: 'webServer' }).info(
            `API available at http://localhost:${PORT}/api`
        );
        withLogContext({ service: 'webServer' }).info('WebSocket ready for real-time updates');
    });
}

export { io, stateManager };
