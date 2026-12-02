/**
 * Single source of truth for Binance endpoints.
 *
 * Two classes of traffic are kept apart:
 *
 *  - PRIVATE (signed account, order and user-data traffic): follows
 *    BINANCE_TESTNET. When it is true, these go to the testnet hosts.
 *  - PUBLIC (market data: candles, tickers, order books, public streams):
 *    always mainnet. Testnet order books and candles are too sparse to
 *    analyse, so analysis reads real market data even when orders are
 *    routed to testnet.
 *
 * Explicit BINANCE_*_URL overrides always win over these defaults.
 */

export interface BinanceEndpoints {
    testnet: boolean;

    // ── Private (follows BINANCE_TESTNET) ──────────────────────────────────
    /** Signed spot REST root (account, orders), without /api/v3. */
    spotRestBaseUrl: string;
    /** Spot authenticated WebSocket API (order placement and user data). */
    spotWsApiUrl: string;
    /** USD-M futures signed REST root. */
    futuresRestBaseUrl: string;
    /** USD-M futures WebSocket root for authenticated use. */
    futuresWsBaseUrl: string;

    // ── Public (always mainnet) ────────────────────────────────────────────
    /** Public spot REST root for ping, time, exchangeInfo, candles, tickers. */
    spotPublicRestBaseUrl: string;
    /** Public market-data REST root for order book snapshots and candles. */
    spotPublicDataRestBaseUrl: string;
    /** Public combined stream root (kline, ticker, listenKey streams). */
    spotMarketWsBaseUrl: string;
    /** Public depth and trade stream root. */
    spotDataStreamBaseUrl: string;
    /** Public USD-M futures REST root (market data only). */
    futuresPublicRestBaseUrl: string;
    /** Public USD-M futures WebSocket root (market data only). */
    futuresPublicWsBaseUrl: string;
}

export function isBinanceTestnetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true|yes)$/i.test((env.BINANCE_TESTNET || '').trim());
}

function pickUrl(override: string | undefined, fallback: string): string {
    const value = (override || '').trim();
    return (value || fallback).replace(/\/$/, '');
}

export function resolveBinanceEndpoints(env: NodeJS.ProcessEnv = process.env): BinanceEndpoints {
    const testnet = isBinanceTestnetEnabled(env);

    return {
        testnet,

        spotRestBaseUrl: pickUrl(
            env.BINANCE_BASE_URL,
            testnet
                ? pickUrl(env.BINANCE_TESTNET_URL, 'https://testnet.binance.vision')
                : 'https://api.binance.com',
        ),
        spotWsApiUrl: (env.BINANCE_WS_API_URL || '').trim()
            || (testnet
                ? 'wss://ws-api.testnet.binance.vision/ws-api/v3'
                : 'wss://ws-api.binance.com:443/ws-api/v3'),
        futuresRestBaseUrl: pickUrl(
            env.BINANCE_FUTURES_BASE_URL,
            testnet ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com',
        ),
        futuresWsBaseUrl: pickUrl(
            env.BINANCE_FUTURES_WS_BASE_URL,
            testnet ? 'wss://stream.binancefuture.com' : 'wss://fstream.binance.com',
        ),

        // data-api.binance.vision serves the same public market-data endpoints as
        // api.binance.com and is not subject to the regional 403 block that
        // api.binance.com applies to some server IPs.
        spotPublicRestBaseUrl: pickUrl(
            env.BINANCE_PUBLIC_BASE_URL || env.BINANCE_BASE_URL,
            'https://data-api.binance.vision',
        ),
        spotPublicDataRestBaseUrl: 'https://data-api.binance.vision',
        spotMarketWsBaseUrl: pickUrl(env.BINANCE_SPOT_WS_BASE_URL, 'wss://stream.binance.com:9443'),
        spotDataStreamBaseUrl: pickUrl(env.BINANCE_SPOT_WS_BASE_URL, 'wss://data-stream.binance.vision'),
        futuresPublicRestBaseUrl: pickUrl(env.BINANCE_FUTURES_PUBLIC_BASE_URL, 'https://fapi.binance.com'),
        futuresPublicWsBaseUrl: pickUrl(env.BINANCE_FUTURES_PUBLIC_WS_BASE_URL, 'wss://fstream.binance.com'),
    };
}
