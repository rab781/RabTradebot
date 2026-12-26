import { binanceNow } from './binanceClock';
import WebSocket from 'ws';
import crypto from 'crypto';
import { resolveBinanceEndpoints } from './binanceEndpoints';
import { logger } from '../utils/logger';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TickerData {
    symbol: string;
    lastPrice: number;
    bidPrice: number;
    askPrice: number;
    volume: number;
    priceChangePercent: number;
}

export interface KlineData {
    symbol: string;
    interval: string;
    openTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    closeTime: number;
    isClosed: boolean;
}

export interface ExecutionReportData {
    orderId: number;
    clientOrderId: string;
    symbol: string;
    side: string;
    status: string; // 'NEW' | 'FILLED' | 'PARTIALLY_FILLED' | 'CANCELED' | 'REJECTED'
    executedQty: number;
    price: number;
    lastFilledPrice: number;
    cumulativeFilledQty: number;
}

export interface AccountPositionData {
    balances: Array<{ asset: string; free: string; locked: string }>;
}

export interface UserDataCallbacks {
    onExecutionReport?: (data: ExecutionReportData) => void;
    onAccountPosition?: (data: AccountPositionData) => void;
}

export interface UserDataStreamSignatureOptions {
    apiKey: string;
    apiSecret: string;
    wsApiUrl?: string;
}

export type AlertCallback = (message: string) => void;

// ─── Stream Metadata ───────────────────────────────────────────────────────────

interface StreamMeta {
    ws: WebSocket;
    type: 'ticker' | 'kline' | 'userData';
    symbol: string;
    reconnectAttempts: number;
    reconnectTimer: NodeJS.Timeout | null;
    /** Timestamp di mana koneksi mulai stabil (≥ 60 detik connected) */
    connectedAt: number | null;
    destroyed: boolean;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

// Resolved at call time: .env is loaded after this module is imported.
function marketWsBaseUrl(): string {
    return `${resolveBinanceEndpoints().spotMarketWsBaseUrl}/ws`;
}
/** Failed attempts in a row before the user is told; reconnecting never stops. */
const ALERT_AFTER_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/**
 * Binance pings every 20 seconds. Without a message or ping for this long the connection is
 * dead even if no close arrived, which happens after the computer slept or changed network.
 */
const SILENT_CONNECTION_MS = 90_000;
const LIVENESS_CHECK_MS = 15_000;

// ─── BinanceWebSocketService ───────────────────────────────────────────────────

export class BinanceWebSocketService {
    /** Map key = streamKey (e.g. "btcusdt_ticker", "btcusdt_kline_1h") */
    private streams = new Map<string, StreamMeta>();
    /** Persistent reconnect counters per stream key, survive meta replacement */
    private reconnectCounters = new Map<string, number>();
    private alertCallback?: AlertCallback;

    constructor(alertCallback?: AlertCallback) {
        this.alertCallback = alertCallback;
    }

    // ── Public API ──────────────────────────────────────────────────────────────

    /**
     * Subscribe to real-time best price ticker for a symbol.
     * Callback is called on every price update (< 1 second cadence on Binance).
     */
    subscribeTickerStream(symbol: string, callback: (data: TickerData) => void): void {
        const key = this.tickerKey(symbol);
        if (this.streams.has(key)) return; // already subscribed

        const url = `${marketWsBaseUrl()}/${symbol.toLowerCase()}@ticker`;
        this.openStream(key, url, 'ticker', symbol, (raw) => {
            const d = JSON.parse(raw);
            callback({
                symbol: d.s,
                lastPrice: parseFloat(d.c),
                bidPrice: parseFloat(d.b),
                askPrice: parseFloat(d.a),
                volume: parseFloat(d.v),
                priceChangePercent: parseFloat(d.P),
            });
        });
    }

    /**
     * Subscribe to kline (candlestick) stream.
     * `isClosed` is true when the candle is finalized.
     */
    subscribeKlineStream(
        symbol: string,
        interval: string,
        callback: (data: KlineData) => void,
    ): void {
        const key = this.klineKey(symbol, interval);
        if (this.streams.has(key)) return;

        const url = `${marketWsBaseUrl()}/${symbol.toLowerCase()}@kline_${interval}`;
        this.openStream(key, url, 'kline', symbol, (raw) => {
            const d = JSON.parse(raw);
            const k = d.k;
            callback({
                symbol: d.s,
                interval: k.i,
                openTime: k.t,
                open: parseFloat(k.o),
                high: parseFloat(k.h),
                low: parseFloat(k.l),
                close: parseFloat(k.c),
                volume: parseFloat(k.v),
                closeTime: k.T,
                isClosed: k.x,
            });
        });
    }

    /**
     * Subscribe to user data stream (order updates, balance changes).
     * Requires a valid listenKey obtained from Binance REST API.
     */
    subscribeUserDataStream(listenKey: string, callbacks: UserDataCallbacks): void {
        const key = `userData_${listenKey.slice(0, 8)}`;
        if (this.streams.has(key)) return;

        const url = `${marketWsBaseUrl()}/${listenKey}`;
        this.openStream(key, url, 'userData', 'userData', (raw) => {
            this.dispatchUserDataEvent(JSON.parse(raw), callbacks);
        });
    }


    /**
     * Binance Spot User Data Stream over the current WebSocket API.
     *
     * The old REST listenKey lifecycle was removed by Binance in February 2026.
     * This signature subscription works with the HMAC API keys already used by
     * RabTradebot and re-subscribes automatically after reconnect.
     */
    subscribeUserDataStreamSignature(
        callbacks: UserDataCallbacks,
        options: UserDataStreamSignatureOptions,
    ): void {
        const apiKey = options.apiKey?.trim();
        const apiSecret = options.apiSecret?.trim();
        if (!apiKey || !apiSecret) {
            throw new Error('BINANCE_API_KEY and BINANCE_API_SECRET are required for User Data Stream subscription.');
        }

        const key = 'userData_wsapi';
        if (this.streams.has(key)) return;

        const url = options.wsApiUrl || resolveBinanceEndpoints().spotWsApiUrl;

        const onMessage = (raw: string) => {
            const envelope = JSON.parse(raw);

            // Request/response frame for the subscription itself.
            if (typeof envelope?.status === 'number' && envelope?.id !== undefined) {
                if (envelope.status >= 400) {
                    this.alertCallback?.(
                        `⚠️ Binance User Data Stream subscription rejected: ${envelope?.error?.msg || envelope.status}`,
                    );
                }
                return;
            }

            // WebSocket API wraps user events as { subscriptionId, event }.
            // Keeping the fallback supports fixtures and any transitional payload.
            const d = envelope?.event ?? envelope;
            this.dispatchUserDataEvent(d, callbacks);
        };

        const onOpen = (ws: WebSocket) => {
            const timestamp = binanceNow();
            const unsignedParams: Record<string, string | number> = { apiKey, timestamp };
            const payload = Object.keys(unsignedParams)
                .sort()
                .map((name) => `${name}=${unsignedParams[name]}`)
                .join('&');
            const signature = crypto
                .createHmac('sha256', apiSecret)
                .update(payload)
                .digest('hex');

            ws.send(JSON.stringify({
                id: `rabtradebot-uds-${timestamp}`,
                method: 'userDataStream.subscribe.signature',
                params: {
                    ...unsignedParams,
                    signature,
                },
            }));
        };

        this.openStream(key, url, 'userData', 'userData', onMessage, onOpen);
    }

    private dispatchUserDataEvent(d: any, callbacks: UserDataCallbacks): void {
        if (d?.e === 'executionReport' && callbacks.onExecutionReport) {
            callbacks.onExecutionReport({
                orderId: Number(d.i),
                clientOrderId: String(d.c ?? ''),
                symbol: String(d.s ?? ''),
                side: String(d.S ?? ''),
                status: String(d.X ?? ''),
                executedQty: parseFloat(d.z ?? '0'),
                price: parseFloat(d.p ?? '0'),
                lastFilledPrice: parseFloat(d.L ?? '0'),
                cumulativeFilledQty: parseFloat(d.z ?? '0'),
            });
        }

        if (d?.e === 'outboundAccountPosition' && callbacks.onAccountPosition) {
            callbacks.onAccountPosition({
                balances: (d.B || []).map((b: any) => ({
                    asset: b.a,
                    free: b.f,
                    locked: b.l,
                })),
            });
        }

        if (d?.e === 'eventStreamTerminated') {
            this.alertCallback?.('⚠️ Binance User Data Stream terminated; reconnect/recovery will be attempted.');
        }
    }

    /** Close all streams for a given symbol across all types */
    unsubscribe(symbol: string): void {
        for (const [key, meta] of this.streams.entries()) {
            if (meta.symbol.toLowerCase() === symbol.toLowerCase()) {
                this.destroyStream(key);
            }
        }
    }

    /** Close all active WebSocket streams */
    unsubscribeAll(): void {
        for (const key of Array.from(this.streams.keys())) {
            this.destroyStream(key);
        }
        this.reconnectCounters.clear();
    }

    /** Return list of active stream keys */
    getActiveStreams(): string[] {
        return Array.from(this.streams.keys());
    }

    /** Return count of active streams */
    getActiveStreamCount(): number {
        return this.streams.size;
    }

    // ── Internal ────────────────────────────────────────────────────────────────

    private openStream(
        key: string,
        url: string,
        type: StreamMeta['type'],
        symbol: string,
        onMessage: (raw: string) => void,
        onOpen?: (ws: WebSocket) => void,
    ): void {
        const ws = new WebSocket(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
        let lastHeardAt = Date.now();
        const livenessTimer = setInterval(() => {
            if (Date.now() - lastHeardAt < SILENT_CONNECTION_MS) return;
            logger.warn(`WebSocket stream [${key}] silent for ${SILENT_CONNECTION_MS / 1000}s; reconnecting`);
            clearInterval(livenessTimer);
            ws.terminate(); // emits 'close', which reconnects
        }, LIVENESS_CHECK_MS);
        livenessTimer.unref?.();

        const meta: StreamMeta = {
            ws,
            type,
            symbol,
            reconnectAttempts: 0,
            reconnectTimer: null,
            connectedAt: null,
            destroyed: false,
        };
        this.streams.set(key, meta);

        ws.on('ping', () => { lastHeardAt = Date.now(); });

        ws.on('open', () => {
            lastHeardAt = Date.now();
            const failed = this.reconnectCounters.get(key) ?? 0;
            if (failed > 0) logger.info(`WebSocket stream [${key}] reconnected after ${failed} attempt(s)`);
            meta.reconnectAttempts = 0;
            meta.connectedAt = Date.now();
            // Reset persistent counter on successful connection
            this.reconnectCounters.delete(key);
            onOpen?.(ws);
        });

        ws.on('message', (data: WebSocket.RawData) => {
            lastHeardAt = Date.now();
            try {
                onMessage(data.toString());
            } catch {
                // ignore malformed messages
            }
        });

        ws.on('error', (_err) => {
            // errors are handled on 'close'
        });

        ws.on('close', () => {
            clearInterval(livenessTimer);
            if (meta.destroyed) return;
            this.scheduleReconnect(key, url, type, symbol, onMessage, meta, onOpen);
        });
    }

    private scheduleReconnect(
        key: string,
        url: string,
        type: StreamMeta['type'],
        symbol: string,
        onMessage: (raw: string) => void,
        meta: StreamMeta,
        onOpen?: (ws: WebSocket) => void,
    ): void {
        if (meta.destroyed) return;

        // Use persistent counter (survives meta replacement on reconnect)
        const attempts = (this.reconnectCounters.get(key) ?? 0) + 1;
        this.reconnectCounters.set(key, attempts);

        if (attempts === ALERT_AFTER_ATTEMPTS + 1) {
            logger.warn(`WebSocket stream [${key}] still down after ${ALERT_AFTER_ATTEMPTS} attempts; retrying every ${MAX_RECONNECT_DELAY_MS / 1000}s`);
            this.alertCallback?.(
                `⚠️ WebSocket stream [${key}] gagal reconnect setelah ${ALERT_AFTER_ATTEMPTS} percobaan. Bot terus mencoba setiap ${MAX_RECONNECT_DELAY_MS / 1000} detik.`,
            );
        }

        const delay = Math.min(
            RECONNECT_BASE_DELAY_MS * Math.pow(2, attempts - 1),
            MAX_RECONNECT_DELAY_MS,
        );

        meta.reconnectTimer = setTimeout(() => {
            if (meta.destroyed) return;
            // Remove old entry and reopen
            this.streams.delete(key);
            this.openStream(key, url, type, symbol, onMessage, onOpen);
        }, delay);
    }

    private destroyStream(key: string): void {
        const meta = this.streams.get(key);
        if (!meta) return;

        meta.destroyed = true;
        if (meta.reconnectTimer) {
            clearTimeout(meta.reconnectTimer);
            meta.reconnectTimer = null;
        }

        if (
            meta.ws.readyState === WebSocket.OPEN ||
            meta.ws.readyState === WebSocket.CONNECTING
        ) {
            meta.ws.terminate();
        }

        this.streams.delete(key);
    }

    // ── Key helpers ─────────────────────────────────────────────────────────────

    tickerKey(symbol: string): string {
        return `${symbol.toLowerCase()}_ticker`;
    }

    klineKey(symbol: string, interval: string): string {
        return `${symbol.toLowerCase()}_kline_${interval}`;
    }
}

/** Singleton instance */
export const binanceWebSocketService = new BinanceWebSocketService();
