import axios from 'axios';
import { resolveBinanceEndpoints } from './binanceEndpoints';
import { ProviderCircuitBreaker, ProviderCircuitSnapshot, CircuitState } from './providerCircuitBreaker';
import * as https from 'https';
import { DataFrame } from '../types/dataframe';
import { dropUnclosedCandles } from './publicCryptoService';
import { svcLine } from '../utils/serviceLog';
import { logger } from '../utils/logger';

/**
 * F9-4: Yahoo's `range` must cover enough bars for the interval. The old fixed
 * `range=1d` returned a single daily candle for the 1d timeframe, which is why
 * 1d analysis found 0 patterns.
 */
export function yahooRangeForInterval(interval: string): string {
    const ranges: Record<string, string> = {
        '1m': '7d',
        '5m': '60d',
        '15m': '60d',
        '30m': '60d',
        '1h': '60d',
        '1d': '1y',
    };
    return ranges[interval] ?? '1mo';
}

/**
 * F9-4 guard: a provider that returns fewer candles than this is treated as a
 * failure so the next provider gets a chance (a 1-candle answer is not data).
 */
export const MIN_PROVIDER_CANDLES = 30;

/** F9-5: hard cap on one provider attempt. */
export const PROVIDER_TIMEOUT_MS = 5000;

/** F9-6: a remembered provider is tried first only for this long. */
export const PROVIDER_PREFERENCE_TTL_MS = 30 * 60 * 1000;

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Moves a recently successful provider to the front. A stale or unknown
 * preference keeps the default order.
 */
export function orderProviders<T extends { name: string }>(
    providers: T[],
    preferred: { name: string; at: number } | undefined,
    now: number,
    ttlMs: number = PROVIDER_PREFERENCE_TTL_MS
): T[] {
    if (!preferred || now - preferred.at >= ttlMs) return providers;
    const first = providers.find((p) => p.name === preferred.name);
    if (!first) return providers;
    return [first, ...providers.filter((p) => p !== first)];
}

/**
 * F9-8: CoinGecko coin ids for the base assets this bot trades. Unknown bases are
 * skipped by the provider rather than guessed.
 */
export const COINGECKO_IDS: Record<string, string> = {
    BTC: 'bitcoin',
    ETH: 'ethereum',
    BNB: 'binancecoin',
    XRP: 'ripple',
    SOL: 'solana',
    ADA: 'cardano',
    DOGE: 'dogecoin',
    LINK: 'chainlink',
    LTC: 'litecoin',
    DOT: 'polkadot',
    AVAX: 'avalanche-2',
    MATIC: 'matic-network',
    TRX: 'tron',
    ATOM: 'cosmos',
    UNI: 'uniswap',
    NEAR: 'near',
};

export function coingeckoIdFor(symbol: string): string | null {
    const base = symbol.toUpperCase().replace(/USDT$|USD$/, '');
    return COINGECKO_IDS[base] ?? null;
}

/**
 * F9-8: CoinGecko's free OHLC endpoint picks its candle size from `days`:
 * 30 days returns 4-hour candles. No other interval maps cleanly, so only 4h is served.
 */
export const COINGECKO_INTERVAL_DAYS: Record<string, number> = { '4h': 30 };

export interface TradingViewConfig {
    theme: 'light' | 'dark';
    interval: string;
    symbol: string;
    containerId: string;
}

export class TradingViewService {
    private config: TradingViewConfig;
    /** F9-7: skip providers that keep failing instead of retrying them on every call. */
    private readonly providerBreaker = new ProviderCircuitBreaker();
    /** F9-6: last provider that succeeded per `symbol|interval`. */
    private readonly lastSuccessful = new Map<string, { name: string; at: number }>();
    private insecureAgent = new https.Agent({ rejectUnauthorized: false });
    private readonly binanceKlinesUrl: string;
    
    /** F9-7: every live instance, so /healthcheck can report the process-wide provider state. */
    private static readonly liveInstances = new Set<TradingViewService>();

    constructor(config: TradingViewConfig) {
        TradingViewService.liveInstances.add(this);
        this.config = config;
        const configuredBase = resolveBinanceEndpoints().spotPublicRestBaseUrl;
        this.binanceKlinesUrl = `${configuredBase}/api/v3/klines`;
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
        try {
            return await axios.get(url, config);
        } catch (error: any) {
            const allowInsecure = process.env.ALLOW_INSECURE_TLS !== 'false';
            if (!allowInsecure || !this.shouldRetryInsecureTls(error)) {
                throw error;
            }

            logger.warn(
                '[TradingViewService] TLS certificate validation failed, retrying with insecure TLS fallback.'
            );

            return axios.get(url, {
                ...config,
                httpsAgent: this.insecureAgent,
            });
        }
    }

    /**
     * Create TradingView widget (FREE - No rate limits)
     * Best for visualization and manual analysis
     */
    createWidget(): string {
        return `
        <div class="tradingview-widget-container" style="height: 500px; width: 100%;">
            <div class="tradingview-widget-container__widget"></div>
            <script type="text/javascript" src="https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js" async>
            {
                "autosize": true,
                "symbol": "${this.config.symbol}",
                "interval": "${this.config.interval}",
                "timezone": "Etc/UTC",
                "theme": "${this.config.theme}",
                "style": "1",
                "locale": "en",
                "toolbar_bg": "#f1f3f6",
                "enable_publishing": false,
                "allow_symbol_change": true,
                "container_id": "${this.config.containerId}",
                "studies": [
                    "RSI@tv-basicstudies",
                    "MACD@tv-basicstudies",
                    "BB@tv-basicstudies"
                ]
            }
            </script>
        </div>
        `;
    }

    /**
     * Get free financial data from multiple sources
        * Fallback chain: Binance -> CoinGecko (4h only) -> Yahoo Finance -> Alpha Vantage -> CryptoCompare
     */
    async getMarketData(symbol: string, interval: string = '5m'): Promise<DataFrame | null> {
        const providers: Array<{ name: string; fetch: () => Promise<DataFrame> }> = [
            // F9-8: Binance public data first (no key, full coverage for crypto pairs).
            { name: 'binance', fetch: () => this.getBinanceData(symbol, interval) },
            { name: 'coingecko', fetch: () => this.getCoinGeckoData(symbol, interval) },
            { name: 'yahoo', fetch: () => this.getYahooFinanceData(symbol, interval) },
            { name: 'alphavantage', fetch: () => this.getAlphaVantageData(symbol, interval) },
            { name: 'cryptocompare', fetch: () => this.getCryptoCompareData(symbol, interval) },
        ];
        const key = `${symbol}|${interval}`;
        // F9-6: start with the provider that last succeeded for this symbol and interval.
        const ordered = orderProviders(providers, this.lastSuccessful.get(key), Date.now());

        for (const provider of ordered) {
            // F9-7: an open circuit is skipped without a network call.
            if (!this.providerBreaker.canRequest(provider.name)) {
                logger.info(svcLine('TradingView', 'SKIP_CIRCUIT_OPEN', `${symbol} ${interval} ${provider.name}`));
                continue;
            }

            const startedAt = Date.now();
            try {
                // F9-5: each provider gets one attempt, capped at PROVIDER_TIMEOUT_MS.
                const frame = await withTimeout(provider.fetch(), PROVIDER_TIMEOUT_MS, provider.name);
                const candleCount = frame?.close?.length ?? 0;
                if (candleCount < MIN_PROVIDER_CANDLES) {
                    throw new Error(`only ${candleCount} candles returned, minimum ${MIN_PROVIDER_CANDLES}`);
                }
                this.providerBreaker.recordSuccess(provider.name);
                this.lastSuccessful.set(key, { name: provider.name, at: Date.now() });
                return frame;
            } catch (error: any) {
                this.providerBreaker.recordFailure(provider.name);
                // F9-5: one attempt per provider, with a per-provider failure log.
                logger.info(
                    svcLine('TradingView', 'PROVIDER_FAIL', `${symbol} ${interval} ${provider.name} ${Date.now() - startedAt}ms: ${error?.message ?? error}`)
                );
            }
        }

        logger.error(svcLine('TradingView', 'ALL_FAILED', `${symbol} ${interval}`));
        return null;
    }

    /** F9-7: circuit state per provider, for /healthcheck. */
    getProviderCircuitStatus(): ProviderCircuitSnapshot[] {
        return this.providerBreaker.getSnapshot();
    }

    /** F9-7: one row per provider across all instances. Worst state wins; failures are summed. */
    static aggregateProviderStatus(): ProviderCircuitSnapshot[] {
        const rank: Record<CircuitState, number> = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };
        const merged = new Map<string, ProviderCircuitSnapshot>();
        for (const svc of TradingViewService.liveInstances) {
            for (const s of svc.getProviderCircuitStatus()) {
                const cur = merged.get(s.provider);
                if (!cur) {
                    merged.set(s.provider, { ...s });
                    continue;
                }
                merged.set(s.provider, {
                    provider: s.provider,
                    state: rank[s.state] > rank[cur.state] ? s.state : cur.state,
                    consecutiveFailures: Math.max(cur.consecutiveFailures, s.consecutiveFailures),
                    totalFailures: cur.totalFailures + s.totalFailures,
                    lastFailureAt: Math.max(cur.lastFailureAt ?? 0, s.lastFailureAt ?? 0) || null,
                });
            }
        }
        return [...merged.values()];
    }

    async getSpotPrice(symbol: string): Promise<number | null> {
        try {
            const base = symbol.replace('USDT', '').replace('USD', '');

            const response = await this.getWithTlsFallback(
                'https://min-api.cryptocompare.com/data/price',
                {
                    params: {
                        fsym: base,
                        tsyms: 'USD',
                    },
                    timeout: 10000,
                }
            );

            const price = Number(response?.data?.USD);
            return Number.isFinite(price) && price > 0 ? price : null;
        } catch (error) {
            logger.warn({ err: error }, `[TradingViewService] Spot price fallback failed for ${symbol}:`);
            return null;
        }
    }

    private async getCryptoCompareData(symbol: string, interval: string): Promise<DataFrame> {
        const base = symbol.replace('USDT', '').replace('USD', '');
        const quote = symbol.endsWith('USDT') ? 'USD' : 'USD';

        const endpoint = interval.endsWith('d')
            ? 'histoday'
            : interval.endsWith('h')
                ? 'histohour'
                : 'histominute';

        let aggregate = 1;
        if (interval.endsWith('m')) {
            aggregate = parseInt(interval.replace('m', ''), 10) || 1;
        } else if (interval.endsWith('h')) {
            aggregate = parseInt(interval.replace('h', ''), 10) || 1;
        } else if (interval.endsWith('d')) {
            aggregate = parseInt(interval.replace('d', ''), 10) || 1;
        }

        const response = await this.getWithTlsFallback(
            `https://min-api.cryptocompare.com/data/v2/${endpoint}`,
            {
                params: {
                    fsym: base,
                    tsym: quote,
                    limit: 500,
                    aggregate,
                },
                timeout: 10000,
            }
        );

        const rows = response?.data?.Data?.Data;
        if (!Array.isArray(rows) || rows.length === 0) {
            throw new Error(`CryptoCompare returned no data for ${symbol}`);
        }

        return {
            date: rows.map((d: any) => new Date((d.time || 0) * 1000)),
            open: rows.map((d: any) => Number(d.open || 0)),
            high: rows.map((d: any) => Number(d.high || 0)),
            low: rows.map((d: any) => Number(d.low || 0)),
            close: rows.map((d: any) => Number(d.close || 0)),
            volume: rows.map((d: any) => Number(d.volumeto || d.volumefrom || 0)),
        };
    }

    /**
     * F9-8: CoinGecko OHLC (no key). The endpoint has no volume, so volume is zero.
     * Serves only intervals in COINGECKO_INTERVAL_DAYS; others throw and fall through.
     */
    private async getCoinGeckoData(symbol: string, interval: string): Promise<DataFrame> {
        const days = COINGECKO_INTERVAL_DAYS[interval];
        if (!days) throw new Error(`CoinGecko OHLC does not serve interval ${interval}`);
        const coinId = coingeckoIdFor(symbol);
        if (!coinId) throw new Error(`no CoinGecko id for ${symbol}`);

        const response = await this.getWithTlsFallback(
            `https://api.coingecko.com/api/v3/coins/${coinId}/ohlc`,
            { params: { vs_currency: 'usd', days }, timeout: PROVIDER_TIMEOUT_MS }
        );

        const rows: number[][] = Array.isArray(response?.data) ? response.data : [];
        const valid = rows.filter((r) => Array.isArray(r) && r.length >= 5);
        return {
            date: valid.map((r) => new Date(r[0])),
            open: valid.map((r) => Number(r[1])),
            high: valid.map((r) => Number(r[2])),
            low: valid.map((r) => Number(r[3])),
            close: valid.map((r) => Number(r[4])),
            volume: valid.map(() => 0),
        };
    }

    private async getYahooFinanceData(symbol: string, interval: string): Promise<DataFrame> {
        // Yahoo Finance is free but unofficial
        const yahooSymbol = symbol.replace('USDT', '-USD');
        const response = await this.getWithTlsFallback(`https://query1.finance.yahoo.com/v8/finance/chart/${yahooSymbol}`, {
            params: {
                interval: this.convertInterval(interval),
                range: yahooRangeForInterval(interval)
            }
        });

        const result = response.data.chart.result[0];
        const timestamps = result.timestamp;
        const ohlcv = result.indicators.quote[0];

        return {
            date: timestamps.map((t: number) => new Date(t * 1000)),
            open: ohlcv.open,
            high: ohlcv.high,
            low: ohlcv.low,
            close: ohlcv.close,
            volume: ohlcv.volume
        };
    }

    private async getAlphaVantageData(symbol: string, interval: string): Promise<DataFrame> {
        // Free API key from: https://www.alphavantage.co/support/#api-key
        const API_KEY = process.env.ALPHAVANTAGE_API_KEY;
        if (!API_KEY) {
            throw new Error('ALPHAVANTAGE_API_KEY is not defined in environment variables');
        }

        const response = await this.getWithTlsFallback('https://www.alphavantage.co/query', {
            params: {
                function: 'CRYPTO_INTRADAY',
                symbol: symbol.replace('USDT', ''),
                market: 'USD',
                interval: this.convertInterval(interval),
                apikey: API_KEY
            }
        });

        // Transform Alpha Vantage data to DataFrame
        const timeSeries = response.data[`Time Series Crypto (${interval})`];
        
        interface AlphaVantageData {
            date: Date;
            open: number;
            high: number;
            low: number;
            close: number;
            volume: number;
        }

        const data: AlphaVantageData[] = Object.entries(timeSeries).map(([time, values]: [string, any]) => ({
            date: new Date(time),
            open: parseFloat(values['1. open']),
            high: parseFloat(values['2. high']),
            low: parseFloat(values['3. low']),
            close: parseFloat(values['4. close']),
            volume: parseFloat(values['5. volume'])
        }));

        return {
            date: data.map((d: AlphaVantageData) => d.date),
            open: data.map((d: AlphaVantageData) => d.open),
            high: data.map((d: AlphaVantageData) => d.high),
            low: data.map((d: AlphaVantageData) => d.low),
            close: data.map((d: AlphaVantageData) => d.close),
            volume: data.map((d: AlphaVantageData) => d.volume)
        };
    }

    private async getBinanceData(symbol: string, interval: string): Promise<DataFrame> {
        // Binance is free with generous rate limits
        const binanceInterval = this.convertToBinanceInterval(interval);
        const response = await this.getWithTlsFallback(this.binanceKlinesUrl, {
            params: {
                symbol: symbol,
                interval: binanceInterval,
                limit: 500
            }
        });

        interface BinanceKlineData {
            date: Date;
            open: number;
            high: number;
            low: number;
            close: number;
            volume: number;
        }

        // The newest kline is usually still forming; keep only finished candles.
        const data: BinanceKlineData[] = dropUnclosedCandles(response.data).map((kline: any[]) => ({
            date: new Date(kline[0]),
            open: parseFloat(kline[1]),
            high: parseFloat(kline[2]),
            low: parseFloat(kline[3]),
            close: parseFloat(kline[4]),
            volume: parseFloat(kline[5])
        }));

        return {
            date: data.map((d: BinanceKlineData) => d.date),
            open: data.map((d: BinanceKlineData) => d.open),
            high: data.map((d: BinanceKlineData) => d.high),
            low: data.map((d: BinanceKlineData) => d.low),
            close: data.map((d: BinanceKlineData) => d.close),
            volume: data.map((d: BinanceKlineData) => d.volume)
        };
    }

    private convertToBinanceInterval(interval: string): string {
        // Binance specific interval mapping
        const binanceIntervalMap: { [key: string]: string } = {
            '1m': '1m',
            '5m': '5m',
            '15m': '15m',
            '30m': '30m',
            '1h': '1h',
            '4h': '4h',
            '1d': '1d'
        };
        return binanceIntervalMap[interval] || interval;
    }

    private convertInterval(interval: string): string {
        // Convert interval for different APIs
        const intervalMap: { [key: string]: string } = {
            // Yahoo Finance & Alpha Vantage format
            '1m': '1min',
            '5m': '5min',
            '15m': '15min',
            '30m': '30min',
            '1h': '60min',
            '4h': '4h',
            '1d': '1day'
        };
        
        // For Binance API, use direct mapping
        const binanceIntervalMap: { [key: string]: string } = {
            '1m': '1m',
            '5m': '5m',
            '15m': '15m',
            '30m': '30m',
            '1h': '1h',
            '4h': '4h',
            '1d': '1d'
        };
        
        return intervalMap[interval] || binanceIntervalMap[interval] || interval;
    }
}
