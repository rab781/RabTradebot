import axios from 'axios';
import * as fs from 'fs';
import * as https from 'https';
import { logger } from '../utils/logger';
import { resolveBinanceEndpoints } from './binanceEndpoints';
import { TtlCache, candleTtlMs, CacheStats } from './marketDataCache';
import { svcLine } from '../utils/serviceLog';

/** F9-3: default candle counts per interval, used when the caller does not ask for a number. */
export const ADAPTIVE_CANDLE_LIMITS: Record<string, number> = {
    '1m': 500,
    '5m': 288,
    '15m': 192,
    '1h': 168,
    '4h': 100,
    '1d': 365,
};

export const TICKER_TTL_MS = 60 * 1000;

/** F9-12: recent trades change every second, so they are kept for 30 seconds. */
export const TRADES_TTL_MS = 30 * 1000;

/** Binance refuses requests above this many klines. */
export const BINANCE_MAX_KLINES = 1000;

/**
 * An explicit limit from the caller is kept (callers depend on it); the table is
 * the default when none is given. Unknown intervals fall back to 100. Results are
 * capped at Binance's maximum.
 */
export function resolveCandleLimit(interval: string, requested?: number): number {
    const base = requested ?? ADAPTIVE_CANDLE_LIMITS[interval] ?? 100;
    return Math.max(1, Math.min(Math.floor(base), BINANCE_MAX_KLINES));
}

/**
 * A kline whose close time is still in the future is the candle being formed right now.
 * Its OHLC changes on every tick, so analysis must not treat it as a finished bar.
 * Rows without a close time are kept as they are.
 */
export function dropUnclosedCandles(rows: any[], now: number = Date.now()): any[] {
    return rows.filter((row) => !(Array.isArray(row) && row.length > 6 && Number(row[6]) >= now));
}

export class PublicCryptoService {
    private readonly BASE_URL: string;
    /** F9-12: candles are cached per symbol/interval/limit with a per-interval TTL. */
    private readonly candleCache = new TtlCache<any[]>();
    /** F9-12: 24hr tickers are cached for TICKER_TTL_MS. */
    private readonly tickerCache = new TtlCache<any>();
    /** F9-12: recent trades are cached per symbol and limit for TRADES_TTL_MS. */
    private readonly tradesCache = new TtlCache<any[]>();
    /** Every live instance, so /healthcheck can report process-wide cache use. */
    private static readonly liveInstances = new Set<PublicCryptoService>();
    private readonly insecureAgent = new https.Agent({ rejectUnauthorized: false });
    private readonly secureAgent?: https.Agent;

    constructor() {
        PublicCryptoService.liveInstances.add(this);
        const configuredBase = resolveBinanceEndpoints().spotPublicRestBaseUrl;
        this.BASE_URL = `${configuredBase}/api/v3`;

        const caCertPath = process.env.BINANCE_CA_CERT_PATH || '';
        if (caCertPath) {
            try {
                const ca = fs.readFileSync(caCertPath, 'utf-8');
                this.secureAgent = new https.Agent({ ca, rejectUnauthorized: true });
                logger.info(svcLine('PublicCrypto', 'INIT', `custom CA certificate ${caCertPath}`));
            } catch (error) {
                logger.error(svcLine('PublicCrypto', 'INIT_ERROR', `BINANCE_CA_CERT_PATH ${caCertPath}: ${(error as Error).message}`));
            }
        }
    }

    private shouldRetryInsecureTls(error: any): boolean {
        const code = String(error?.code || '');
        const message = String(error?.message || '').toLowerCase();

        return (
            code.includes('CERT') ||
            code.includes('UNABLE_TO_GET_ISSUER_CERT') ||
            message.includes('unable to get local issuer certificate') ||
            message.includes('self signed certificate')
        );
    }

    private async getWithTlsFallback(url: string, config: any): Promise<any> {
        const requestConfig = this.secureAgent
            ? {
                  ...config,
                  httpsAgent: this.secureAgent,
              }
            : config;

        try {
            return await axios.get(url, requestConfig);
        } catch (error: any) {
            const allowInsecure = process.env.ALLOW_INSECURE_TLS !== 'false';
            if (!allowInsecure || !this.shouldRetryInsecureTls(error)) {
                throw error;
            }

            logger.warn(
                svcLine('PublicCrypto', 'TLS_FALLBACK', 'certificate validation failed, retrying without verification')
            );

            return axios.get(url, {
                ...requestConfig,
                httpsAgent: this.insecureAgent,
            });
        }
    }

    /** F9-13: hit rate of the candle cache, for /healthcheck. */
    getCandleCacheStats(): CacheStats {
        return this.candleCache.stats();
    }

    /** F9-13: candle cache totals across every live instance, for /healthcheck. */
    static aggregateCandleCacheStats(): CacheStats {
        let hits = 0;
        let misses = 0;
        let entries = 0;
        for (const svc of PublicCryptoService.liveInstances) {
            const s = svc.getCandleCacheStats();
            hits += s.hits;
            misses += s.misses;
            entries += s.entries;
        }
        const lookups = hits + misses;
        return { hits, misses, entries, hitRate: lookups === 0 ? 0 : hits / lookups };
    }

    async getCandlestickData(symbol: string, interval: string = '1h', requestedLimit?: number): Promise<any[]> {
        const limit = resolveCandleLimit(interval, requestedLimit);
        const cacheKey = `${symbol}|${interval}|${limit}`;
        const cached = this.candleCache.get(cacheKey);
        if (cached) {
            logger.info(svcLine('PublicCrypto', 'CACHE_HIT', cacheKey));
            return cached;
        }

        const fetchStartedAt = Date.now();
        try {
            
            const response = await this.getWithTlsFallback(`${this.BASE_URL}/klines`, {
                params: {
                    symbol,
                    interval,
                    limit
                },
                timeout: 10000
            });

            logger.info(svcLine('PublicCrypto', 'FETCH', `${symbol} klines ${interval} limit=${limit} -> ${response.data.length} candles in ${Date.now() - fetchStartedAt}ms`));
            // F9-1: surface short responses instead of silently analysing less data.
            if (response.data.length < limit * 0.8) {
                logger.warn(svcLine('PublicCrypto', 'SHORT_RESPONSE', `${symbol} klines ${interval} got ${response.data.length} of requested ${limit}`));
            }
            // The newest kline is usually still forming; keep only finished candles.
            const closed = dropUnclosedCandles(response.data);
            this.candleCache.set(cacheKey, closed, candleTtlMs(interval));
            logger.info(svcLine('PublicCrypto', 'CACHE_SET', cacheKey));
            return closed;
        } catch (error: any) {
            logger.error({ err: error.message }, svcLine('PublicCrypto', 'FETCH_ERROR', `${symbol} klines ${interval}`));
            
            if (error.response?.status === 400) {
                throw new Error(`Invalid symbol: ${symbol}. Please check if the symbol exists on Binance.`);
            } else if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
                throw new Error(`Network error while fetching data for ${symbol}. Please check your internet connection.`);
            } else if (error.response?.status === 429) {
                throw new Error(`Rate limit exceeded for ${symbol}. Please try again in a few moments.`);
            }
            
            throw error;
        }
    }

    /** F9-15: drop cached candles and tickers for one symbol, or for all symbols when none is given. */
    clearCaches(symbol?: string): number {
        const prefix = symbol ? `${symbol.toUpperCase()}|` : '';
        const candles = this.candleCache.clearMatching((key) => key.startsWith(prefix));
        const tickers = this.tickerCache.clearMatching((key) => key.startsWith(prefix));
        const trades = this.tradesCache.clearMatching((key) => key.startsWith(prefix));
        return candles + tickers + trades;
    }

    async get24hrTicker(symbol: string): Promise<any> {
        const cacheKey = `${symbol}|ticker`;
        const cached = this.tickerCache.get(cacheKey);
        if (cached) {
            logger.info(svcLine('PublicCrypto', 'CACHE_HIT', cacheKey));
            return cached;
        }

        try {
            const fetchStartedAt = Date.now();

            const response = await this.getWithTlsFallback(`${this.BASE_URL}/ticker/24hr`, {
                params: { symbol },
                timeout: 10000
            });

            logger.info(svcLine('PublicCrypto', 'FETCH', `${symbol} 24hr ticker in ${Date.now() - fetchStartedAt}ms`));
            // F9-12: tickers change quickly, so they live for one minute.
            this.tickerCache.set(cacheKey, response.data, TICKER_TTL_MS);
            return response.data;
        } catch (error: any) {
            logger.error({ err: error.message }, svcLine('PublicCrypto', 'FETCH_ERROR', `${symbol} 24hr ticker`));
            
            if (error.response?.status === 400) {
                throw new Error(`Invalid symbol: ${symbol}. Please check if the symbol exists on Binance.`);
            }
            
            throw error;
        }
    }

    async getRecentTrades(symbol: string, limit: number = 500): Promise<any[]> {
        const cacheKey = `${symbol}|trades|${limit}`;
        const cached = this.tradesCache.get(cacheKey);
        if (cached) {
            logger.info(svcLine('PublicCrypto', 'CACHE_HIT', cacheKey));
            return cached;
        }

        try {
            const fetchStartedAt = Date.now();

            const response = await this.getWithTlsFallback(`${this.BASE_URL}/trades`, {
                params: {
                    symbol,
                    limit
                },
                timeout: 10000
            });

            logger.info(svcLine('PublicCrypto', 'FETCH', `${symbol} trades limit=${limit} -> ${response.data.length} trades in ${Date.now() - fetchStartedAt}ms`));
            this.tradesCache.set(cacheKey, response.data, TRADES_TTL_MS);
            return response.data;
        } catch (error: any) {
            logger.error({ err: error.message }, svcLine('PublicCrypto', 'FETCH_ERROR', `${symbol} trades`));
            
            if (error.response?.status === 400) {
                throw new Error(`Invalid symbol: ${symbol}. Please check if the symbol exists on Binance.`);
            }
            
            throw error;
        }
    }
}
