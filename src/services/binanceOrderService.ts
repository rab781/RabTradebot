import axios, { AxiosError, AxiosProxyConfig, AxiosRequestConfig, AxiosResponse } from 'axios';
import { resolveBinanceEndpoints } from './binanceEndpoints';
import crypto from 'crypto';
import { binanceNow, recordServerTime } from './binanceClock';
import { logger } from '../utils/logger';
import { rateLimiter, RateLimiterSnapshot } from './rateLimiter';
import {
    LegacySpotMarketTradeRules,
    floorToStepSize,
    parseBinanceSpotSymbolRules,
    toLegacySpotMarketTradeRules,
} from './exchangeRules/binanceSpotRules';
export type BinanceOrderSide = 'BUY' | 'SELL';

export interface BinanceOrderResponse {
    symbol: string;
    orderId: number;
    status: string;
    executedQty: string;
    cummulativeQuoteQty: string;
    price: string;
    origQty: string;
    type: string;
    side: BinanceOrderSide;
    stopPrice?: string;
}

export interface BinanceOpenOrder {
    symbol: string;
    orderId: number;
    price: string;
    origQty: string;
    executedQty: string;
    status: string;
    type: string;
    side: BinanceOrderSide;
    stopPrice: string;
    time: number;
}

export interface BinanceBalance {
    asset: string;
    free: string;
    locked: string;
}

export interface BinanceRestHealthProbeResult {
    reachable: boolean;
    latencyMs: number;
    error?: string;
}

export type SymbolTradeRules = LegacySpotMarketTradeRules;

type RateLimitBucket = 'rest' | 'order';

export class BinanceOrderService {
    private readonly baseUrl: string;
    private readonly apiKey: string;
    private readonly apiSecret: string;
    private readonly timeoutMs: number;
    private readonly recvWindow: number;

    private readonly defaultEndpointWeight: number;
    private readonly rateLimiterTimeoutMs: number;

    constructor() {
        this.baseUrl = resolveBinanceEndpoints().spotRestBaseUrl;
        this.apiKey = process.env.BINANCE_API_KEY || '';
        this.apiSecret = process.env.BINANCE_API_SECRET || '';
        this.timeoutMs = parseInt(process.env.BINANCE_ORDER_TIMEOUT_MS || '12000', 10);
        this.recvWindow = parseInt(process.env.BINANCE_RECV_WINDOW || '5000', 10);

        this.defaultEndpointWeight = parseInt(process.env.BINANCE_DEFAULT_ENDPOINT_WEIGHT || '1', 10);
        this.rateLimiterTimeoutMs = parseInt(process.env.BINANCE_RATE_LIMITER_TIMEOUT_MS || '30000', 10);
    }

    isConfigured(): boolean {
        return !!this.apiKey && !!this.apiSecret;
    }

    getBaseUrl(): string {
        return this.baseUrl;
    }

    getRateLimiterSnapshot(): RateLimiterSnapshot {
        return rateLimiter.getSnapshot();
    }

    /**
     * DEV1-B read-only reachability probe using the exact same Spot base URL,
     * proxy configuration, timeout, and rate-limiter path as live execution.
     * This method never submits or mutates an exchange order.
     */
    async checkPublicHealth(): Promise<BinanceRestHealthProbeResult> {
        const startedAt = Date.now();

        try {
            await this.publicRequest<Record<string, never>>(
                '/api/v3/ping',
                undefined,
                1,
            );

            return {
                reachable: true,
                latencyMs: Date.now() - startedAt,
            };
        } catch (error) {
            return {
                reachable: false,
                latencyMs: Date.now() - startedAt,
                error: error instanceof Error
                    ? error.message
                    : String(error),
            };
        }
    }

    roundToStepSize(quantity: number, stepSize: number): number {
        return floorToStepSize(quantity, stepSize);
    }

    async placeMarketOrder(symbol: string, side: BinanceOrderSide, quantity: number): Promise<BinanceOrderResponse> {
        return this.privateRequest<BinanceOrderResponse>(
            'POST',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                side,
                type: 'MARKET',
                quantity,
            },
            1,
            'order',
        );
    }

    async placeLimitOrder(symbol: string, side: BinanceOrderSide, quantity: number, price: number): Promise<BinanceOrderResponse> {
        return this.privateRequest<BinanceOrderResponse>(
            'POST',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                side,
                type: 'LIMIT',
                timeInForce: 'GTC',
                quantity,
                price,
            },
            1,
            'order',
        );
    }

    async placeStopLossLimitOrder(
        symbol: string,
        side: BinanceOrderSide,
        quantity: number,
        stopPrice: number,
        limitPrice: number,
    ): Promise<BinanceOrderResponse> {
        return this.privateRequest<BinanceOrderResponse>(
            'POST',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                side,
                type: 'STOP_LOSS_LIMIT',
                timeInForce: 'GTC',
                quantity,
                stopPrice,
                price: limitPrice,
            },
            1,
            'order',
        );
    }

    async placeTakeProfitLimitOrder(
        symbol: string,
        side: BinanceOrderSide,
        quantity: number,
        stopPrice: number,
        limitPrice: number,
    ): Promise<BinanceOrderResponse> {
        return this.privateRequest<BinanceOrderResponse>(
            'POST',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                side,
                type: 'TAKE_PROFIT_LIMIT',
                timeInForce: 'GTC',
                quantity,
                stopPrice,
                price: limitPrice,
            },
            1,
            'order',
        );
    }

    async cancelOrder(symbol: string, orderId: number): Promise<Record<string, unknown>> {
        return this.privateRequest<Record<string, unknown>>(
            'DELETE',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                orderId,
            },
            1,
            'order',
        );
    }

    async cancelAllOpenOrders(symbol: string): Promise<Array<Record<string, unknown>>> {
        return this.privateRequest<Array<Record<string, unknown>>>(
            'DELETE',
            '/api/v3/openOrders',
            {
                symbol: symbol.toUpperCase(),
            },
            1,
            'order',
        );
    }

    async getOpenOrders(symbol?: string): Promise<BinanceOpenOrder[]> {
        const params = symbol ? { symbol: symbol.toUpperCase() } : undefined;
        return this.privateRequest<BinanceOpenOrder[]>('GET', '/api/v3/openOrders', params, 1, 'rest');
    }

    async getOrderStatus(symbol: string, orderId: number): Promise<BinanceOrderResponse> {
        return this.privateRequest<BinanceOrderResponse>(
            'GET',
            '/api/v3/order',
            {
                symbol: symbol.toUpperCase(),
                orderId,
            },
            1,
            'rest',
        );
    }


    async getAllPrices(): Promise<Record<string, number>> {
        const data = await this.publicRequest<Array<{ symbol: string; price: string }>>(
            '/api/v3/ticker/price',
            undefined,
            2,
        );
        const result: Record<string, number> = {};
        for (const item of data) {
            result[item.symbol] = parseFloat(item.price);
        }
        return result;
    }

    async getCurrentPrice(symbol: string): Promise<number> {
        const data = await this.publicRequest<{ symbol: string; price: string }>(
            '/api/v3/ticker/price',
            { symbol: symbol.toUpperCase() },
            1,
        );
        return parseFloat(data.price);
    }

    async getAccountBalance(): Promise<BinanceBalance[]> {
        const account = await this.privateRequest<{ balances: BinanceBalance[] }>('GET', '/api/v3/account', undefined, 10);
        return (account.balances || []).filter((b) => parseFloat(b.free) > 0 || parseFloat(b.locked) > 0);
    }

    async getSymbolInfo(symbol: string): Promise<SymbolTradeRules> {
        const upperSymbol = symbol.toUpperCase();
        const res = await this.publicRequest<{
            symbols: Array<{
                symbol: string;
                status: string;
                baseAsset: string;
                quoteAsset: string;
                filters: Array<Record<string, unknown>>;
                orderTypes?: string[];
                isSpotTradingAllowed?: boolean;
            }>;
        }>(
            '/api/v3/exchangeInfo',
            { symbol: upperSymbol },
            20,
        );

        const info = res.symbols?.find((item) => item.symbol === upperSymbol);
        if (!info) {
            throw new Error(`Symbol not found in exchangeInfo: ${upperSymbol}`);
        }

        const parsed = parseBinanceSpotSymbolRules(info);
        return toLegacySpotMarketTradeRules(parsed);
    }

    /** Measures the difference between this computer's clock and Binance's. Returns it in ms (server - local). */
    async syncClock(): Promise<number> {
        const requestedAt = Date.now();
        const response = await axios.request<{ serverTime: number }>(
            this.buildRequestConfig({ method: 'GET', url: `${this.baseUrl}/api/v3/time` }),
        );
        return recordServerTime(Number(response.data?.serverTime), requestedAt, Date.now());
    }

    private async publicRequest<T>(path: string, params?: Record<string, unknown>, weight?: number): Promise<T> {
        return this.requestWithRetry<T>(
            async () => {
                const config = this.buildRequestConfig({ method: 'GET', url: `${this.baseUrl}${path}`, params });
                return axios.request<T>(config);
            },
            weight ?? this.defaultEndpointWeight,
            'rest',
        );
    }

    private async privateRequest<T>(
        method: 'GET' | 'POST' | 'DELETE',
        path: string,
        params?: Record<string, unknown>,
        weight?: number,
        bucket: RateLimitBucket = 'rest',
    ): Promise<T> {
        if (!this.isConfigured()) {
            throw new Error('Binance API keys are not configured. Set BINANCE_API_KEY and BINANCE_API_SECRET.');
        }

        return this.requestWithRetry<T>(
            async () => {
                // Inside the retry closure, so a retry after a clock sync is signed again.
                const timestamp = binanceNow();
                const signedParams: Record<string, unknown> = {
                    ...(params || {}),
                    recvWindow: this.recvWindow,
                    timestamp,
                };

                // Binance verifies the signature against the query string exactly
                // as sent, so send the signed string itself. Handing the params to
                // axios let it serialize them in a different order than the
                // signed (sorted) one, and every request with params beyond
                // recvWindow/timestamp, i.e. every order, failed with -1022.
                const queryString = this.toQueryString(signedParams);
                const signature = this.sign(queryString);

                const config = this.buildRequestConfig({
                    method,
                    url: `${this.baseUrl}${path}?${queryString}&signature=${signature}`,
                    headers: {
                        'X-MBX-APIKEY': this.apiKey,
                    },
                });

                return axios.request<T>(config);
            },
            weight ?? this.defaultEndpointWeight,
            bucket,
        );
    }

    private async requestWithRetry<T>(
        requestFn: () => Promise<AxiosResponse<T>>,
        weight: number,
        bucket: RateLimitBucket,
    ): Promise<T> {
        const maxRetries = 3;
        const baseDelayMs = 1000;
        let clockSynced = false;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            await rateLimiter.acquire(bucket, weight, this.rateLimiterTimeoutMs);

            try {
                const response = await requestFn();
                rateLimiter.syncFromHeaders(response.headers as Record<string, unknown>);
                return response.data;
            } catch (error) {
                const axiosError = error as AxiosError<{ code?: number; msg?: string }>;
                const binanceCode = axiosError.response?.data?.code;
                const statusCode = axiosError.response?.status;

                if (axiosError.response?.headers) {
                    rateLimiter.syncFromHeaders(axiosError.response.headers as Record<string, unknown>);
                }

                // -1021: refused for its timestamp before it was processed, so sending
                // it again cannot place an order twice.
                if (binanceCode === -1021 && !clockSynced && attempt < maxRetries) {
                    clockSynced = true;
                    try {
                        const offset = await this.syncClock();
                        logger.warn(`[BinanceClock] timestamp refused, corrected by ${offset}ms and retrying`);
                        continue;
                    } catch (syncError) {
                        logger.warn(`[BinanceClock] sync failed: ${(syncError as Error).message}`);
                    }
                }

                const shouldNeverRetry = binanceCode === -2010 || binanceCode === -1121;
                const shouldRetryHttp = statusCode === 429 || (typeof statusCode === 'number' && statusCode >= 500);
                const isLastAttempt = attempt === maxRetries;

                if (shouldNeverRetry || !shouldRetryHttp || isLastAttempt) {
                    throw new Error(this.formatAxiosError(axiosError));
                }

                const delay = baseDelayMs * Math.pow(2, attempt);
                await this.sleep(delay);
            }
        }

        throw new Error('Request failed unexpectedly after retry loop');
    }

    private toQueryString(params: Record<string, unknown>): string {
        const entries = Object.entries(params)
            .filter(([, v]) => v !== undefined && v !== null)
            .sort(([a], [b]) => a.localeCompare(b));

        return entries
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(this.formatParamValue(v))}`)
            .join('&');
    }

    /** Plain decimal for numbers: Binance rejects exponent forms such as 1e-7. */
    private formatParamValue(value: unknown): string {
        if (typeof value === 'number' && Number.isFinite(value)) {
            const text = String(value);
            if (!/e/i.test(text)) return text;
            return value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
        }
        return String(value);
    }

    private sign(payload: string): string {
        return crypto.createHmac('sha256', this.apiSecret).update(payload).digest('hex');
    }

    private decimalPlaces(value: number): number {
        if (!Number.isFinite(value)) return 0;
        const s = value.toString().toLowerCase();
        if (s.includes('e-')) {
            const [, exp] = s.split('e-');
            return parseInt(exp, 10);
        }

        const dot = s.indexOf('.');
        return dot === -1 ? 0 : s.length - dot - 1;
    }

    private buildRequestConfig(config: AxiosRequestConfig): AxiosRequestConfig {
        const proxyUrl = process.env.BINANCE_PROXY_URL;
        if (!proxyUrl) {
            return { timeout: this.timeoutMs, ...config };
        }

        const proxy = this.parseProxyUrl(proxyUrl);
        if (!proxy) {
            return { timeout: this.timeoutMs, ...config };
        }

        return {
            timeout: this.timeoutMs,
            proxy,
            ...config,
        };
    }

    private parseProxyUrl(proxyUrl: string): AxiosProxyConfig | undefined {
        try {
            const parsed = new URL(proxyUrl);
            if (!parsed.hostname || !parsed.port) {
                return undefined;
            }

            const cfg: AxiosProxyConfig = {
                protocol: parsed.protocol.replace(':', ''),
                host: parsed.hostname,
                port: Number(parsed.port),
            };

            if (parsed.username || parsed.password) {
                cfg.auth = {
                    username: decodeURIComponent(parsed.username),
                    password: decodeURIComponent(parsed.password),
                };
            }

            return cfg;
        } catch {
            return undefined;
        }
    }

    private formatAxiosError(error: AxiosError<{ code?: number; msg?: string }>): string {
        const status = error.response?.status;
        const code = error.response?.data?.code;
        const msg = error.response?.data?.msg || error.message;

        if (status || code) {
            return `Binance request failed (status=${status ?? 'N/A'}, code=${code ?? 'N/A'}): ${msg}`;
        }

        return `Binance request failed: ${msg}`;
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}


export const binanceOrderService = new BinanceOrderService();
