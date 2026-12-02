/**
 * Single source of truth for Binance endpoints.
 *
 * BINANCE_TESTNET=true switches every Binance client (REST, market WebSocket,
 * user-data WebSocket API, USD-M futures) to its testnet counterpart. Explicit
 * BINANCE_*_URL overrides always win over both defaults.
 */

export interface BinanceEndpoints {
    testnet: boolean;
    /** Spot REST root, without /api/v3. */
    spotRestBaseUrl: string;
    /** Spot public market-data REST root (order book snapshots, candles). */
    spotPublicDataRestBaseUrl: string;
    /** Spot combined/market stream root (kline, ticker, listenKey streams). */
    spotMarketWsBaseUrl: string;
    /** Spot public data stream root (depth and trade streams). */
    spotDataStreamBaseUrl: string;
    /** Spot authenticated WebSocket API (order placement and user data). */
    spotWsApiUrl: string;
    /** USD-M futures REST root. */
    futuresRestBaseUrl: string;
    /** USD-M futures WebSocket root. */
    futuresWsBaseUrl: string;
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
        spotPublicDataRestBaseUrl: testnet
            ? pickUrl(env.BINANCE_TESTNET_URL, 'https://testnet.binance.vision')
            : 'https://data-api.binance.vision',
        spotMarketWsBaseUrl: pickUrl(
            env.BINANCE_SPOT_WS_BASE_URL,
            testnet ? 'wss://stream.testnet.binance.vision:9443' : 'wss://stream.binance.com:9443',
        ),
        spotDataStreamBaseUrl: pickUrl(
            env.BINANCE_SPOT_WS_BASE_URL,
            testnet ? 'wss://stream.testnet.binance.vision:9443' : 'wss://data-stream.binance.vision',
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
    };
}
