// F8-14: API client. Attaches the JWT from localStorage; the token arrives once in the
// URL fragment of the /dashboard link from Telegram and is stored, then removed from the URL.

export const TOKEN_KEY = 'rabtradebot.token';
const REQUEST_TIMEOUT_MS = 15_000;

export class ApiError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
    }
}

/** Takes `#token=...` from the URL (if present), stores it, and strips it from the address bar. */
export function captureTokenFromUrl(): void {
    const hash = window.location.hash;
    if (!hash.startsWith('#token=')) return;
    const token = decodeURIComponent(hash.slice('#token='.length));
    if (token) localStorage.setItem(TOKEN_KEY, token);
    history.replaceState(null, '', `${window.location.pathname}#/dashboard`);
}

export function getToken(): string | null {
    return localStorage.getItem(TOKEN_KEY);
}

export function clearToken(): void {
    localStorage.removeItem(TOKEN_KEY);
}

/** Plain-language reason for a failed call, shown in the page banner. */
export function describeApiError(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.status === 401) return 'Not signed in or the link expired. Send /dashboard to the bot in Telegram for a new link.';
        if (error.status === 503 && /auth/i.test(error.message)) {
            return 'Dashboard sign-in is not configured on the bot. Set API_JWT_SECRET in .env and restart the bot.';
        }
        if (error.status === 429) return 'Too many requests. The dashboard will retry shortly.';
        return error.message;
    }
    if (error instanceof DOMException && error.name === 'AbortError') return 'The bot did not answer in time.';
    return error instanceof Error ? error.message : String(error);
}

export function getJson<T>(path: string): Promise<T> {
    return requestJson<T>('GET', path);
}

export function postJson<T>(path: string, body: unknown): Promise<T> {
    return requestJson<T>('POST', path, body);
}

async function requestJson<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const token = getToken();
    if (!token) throw new ApiError(401, 'No token');

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}` };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(path, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            cache: 'no-store',
            signal: controller.signal,
        });
        let payload: unknown = null;
        try {
            payload = await res.json();
        } catch {
            payload = null;
        }
        if (!res.ok) {
            if (res.status === 401) clearToken();
            const message = (payload as { error?: string } | null)?.error || `HTTP ${res.status} from ${path}`;
            throw new ApiError(res.status, message);
        }
        return payload as T;
    } finally {
        window.clearTimeout(timer);
    }
}

// Response shapes of the bot's /api routes (src/api/apiRouter.ts).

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
    entryTime: string;
    currentPrice: number | null;
    unrealizedPnL: number | null;
}

export interface PortfolioView {
    totalBalance: number | null;
    availableBalance: number | null;
    balanceSource: string;
    openPositions: PositionView[];
    unrealizedPnL: number | null;
    marginUsed: number;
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
    entryTime: string;
    exitTime: string | null;
    duration: number;
}

export interface MonthlyReturn {
    month: string; // YYYY-MM, UTC
    profit: number;
    trades: number;
}

export interface PerformanceView {
    closedTrades: number;
    equityCurve: Array<{ time: string; equity: number }>;
    sharpeRatio: number | null;
    sortinoRatio: number | null;
    calmarRatio: number | null;
    monthlyReturns: MonthlyReturn[];
    maxDrawdown: number;
    maxDrawdownPct: number | null;
    totalReturn: number;
    winRate: number | null;
    profitFactor: number | null;
}

export interface LiveStatusView {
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

export interface BacktestResultView {
    strategy: string;
    symbol: string;
    timeframe: string;
    period: { start: string; end: string };
    totalTrades: number;
    winRate: number; // percent
    roi: number; // percent
    sharpe: number | null;
    maxDrawdown: number; // percent
    params: unknown;
    createdAt: string;
}

export type BacktestJobPhase = 'queued' | 'downloading' | 'backtesting' | 'saving' | 'done' | 'failed';

export interface BacktestJobView {
    id: string;
    symbol: string;
    days: number;
    phase: BacktestJobPhase;
    queuedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    position: number;
    error: string | null;
    summary: {
        strategy: string;
        timeframe: string;
        startDate: string;
        endDate: string;
        totalTrades: number;
        winRate: number; // percent
        profitFactor: number | null;
        totalProfit: number;
        totalProfitPct: number;
        maxDrawdownPct: number;
        sharpeRatio: number | null;
        startingBalance: number;
        finalBalance: number;
        equityCurve: Array<{ time: string; equity: number }>;
    } | null;
}

export interface CandleCloseView {
    time: number; // open time, ms
    close: number;
}

export interface SentimentView {
    symbol: string;
    fetchedAt: string | null;
    score: number | null; // -1..+1
    positive: number;
    negative: number;
    neutral: number;
    articles: Array<{ title: string; source: string; publishedAt: string; sentiment: 'positive' | 'negative' | 'neutral' }>;
}

export interface MlView {
    checked: number;
    correct: number;
    pending: number;
    accuracy: number | null; // fraction 0..1
    avgConfidence: number | null; // fraction 0..1
    recentAccuracy: number | null; // fraction 0..1
    matrix: number[][]; // [predicted][actual]: up, down, neutral
}

export interface SignalView {
    timestamp: string;
    symbol: string;
    action: string;
    price: number;
    confidence: number; // fraction 0..1
    reasoning: string | null;
}
