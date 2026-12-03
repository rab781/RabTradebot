/**
 * F8-8: WebSocket endpoint /ws/market for browsers.
 *
 * Protocol (JSON text frames):
 *   client -> {"type":"auth","token":"<JWT from /api/auth/token>"}   must be the first message, within 10 s
 *   client -> {"type":"subscribe","symbols":["BTCUSDT","XRPUSDT"]}
 *   client -> {"type":"unsubscribe","symbols":["BTCUSDT"]}
 *   server -> {"type":"ticker","symbol","price","change24h","volume"}
 *
 * Binance ticker streams are opened on demand, one per symbol, and shared by every client.
 * A stream is not closed when its last client leaves: BinanceWebSocketService.unsubscribe()
 * also closes kline streams for the same symbol, which the trading loop depends on.
 */
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { verifyJwt } from './auth';
import { binanceWebSocketService, TickerData } from '../services/binanceWebSocketService';
import { logger } from '../utils/logger';

export const MARKET_WS_PATH = '/ws/market';
export const AUTH_TIMEOUT_MS = 10_000;
export const MAX_SYMBOLS_PER_CLIENT = 10;
export const MAX_SYMBOLS_TOTAL = 20;
const SYMBOL_PATTERN = /^[A-Z0-9]{2,20}$/;
const CLOSE_UNAUTHORIZED = 4401;

export type ClientMessage =
    | { type: 'auth'; token: string }
    | { type: 'subscribe' | 'unsubscribe'; symbols: string[] }
    | { error: string };

/** Parses one client frame. Symbols are upper-cased and validated. */
export function parseClientMessage(raw: string): ClientMessage {
    let data: any;
    try {
        data = JSON.parse(raw);
    } catch {
        return { error: 'message must be JSON' };
    }
    if (!data || typeof data !== 'object') return { error: 'message must be an object' };

    if (data.type === 'auth') {
        return typeof data.token === 'string' && data.token.length > 0
            ? { type: 'auth', token: data.token }
            : { error: 'auth needs a token' };
    }
    if (data.type === 'subscribe' || data.type === 'unsubscribe') {
        if (!Array.isArray(data.symbols)) return { error: `${data.type} needs a symbols array` };
        if (data.symbols.length === 0 || data.symbols.length > MAX_SYMBOLS_PER_CLIENT) {
            return { error: `symbols must hold 1 to ${MAX_SYMBOLS_PER_CLIENT} entries` };
        }
        const symbols: string[] = [];
        for (const s of data.symbols) {
            const upper = typeof s === 'string' ? s.trim().toUpperCase() : '';
            if (!SYMBOL_PATTERN.test(upper)) return { error: `invalid symbol: ${String(s)}` };
            if (!symbols.includes(upper)) symbols.push(upper);
        }
        return { type: data.type, symbols };
    }
    return { error: 'unknown message type' };
}

/** Maps Binance ticker data to the browser message format. */
export function toTickerMessage(d: TickerData): { type: 'ticker'; symbol: string; price: number; change24h: number; volume: number } {
    return {
        type: 'ticker',
        symbol: d.symbol,
        price: d.lastPrice,
        change24h: d.priceChangePercent,
        volume: d.volume,
    };
}

interface Client {
    ws: WebSocket;
    authed: boolean;
    symbols: Set<string>;
    authTimer: NodeJS.Timeout;
}

/** symbol -> clients subscribed to it */
const subscribers = new Map<string, Set<Client>>();
/** symbols whose Binance ticker stream is already open */
const openStreams = new Set<string>();

function send(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function ensureStream(symbol: string): boolean {
    if (openStreams.has(symbol)) return true;
    if (openStreams.size >= MAX_SYMBOLS_TOTAL) return false;
    openStreams.add(symbol);
    binanceWebSocketService.subscribeTickerStream(symbol, (d) => {
        const subs = subscribers.get(symbol);
        if (!subs || subs.size === 0) return;
        const msg = toTickerMessage(d);
        for (const client of subs) send(client.ws, msg);
    });
    return true;
}

function removeClient(client: Client): void {
    for (const symbol of client.symbols) {
        subscribers.get(symbol)?.delete(client);
        if (subscribers.get(symbol)?.size === 0) subscribers.delete(symbol);
    }
    client.symbols.clear();
    clearTimeout(client.authTimer);
}

function handleMessage(client: Client, raw: string): void {
    const msg = parseClientMessage(raw);
    if ('error' in msg) {
        send(client.ws, { type: 'error', message: msg.error });
        return;
    }

    if (msg.type === 'auth') {
        const key = process.env.API_JWT_SECRET || '';
        if (!key || !verifyJwt(msg.token, key)) {
            client.ws.close(CLOSE_UNAUTHORIZED, 'unauthorized');
            return;
        }
        client.authed = true;
        clearTimeout(client.authTimer);
        send(client.ws, { type: 'auth', ok: true });
        return;
    }

    if (!client.authed) {
        send(client.ws, { type: 'error', message: 'authenticate first' });
        return;
    }

    if (msg.type === 'subscribe') {
        const rejected: string[] = [];
        for (const symbol of msg.symbols) {
            if (client.symbols.has(symbol)) continue;
            if (!ensureStream(symbol)) {
                rejected.push(symbol);
                continue;
            }
            client.symbols.add(symbol);
            if (!subscribers.has(symbol)) subscribers.set(symbol, new Set());
            subscribers.get(symbol)!.add(client);
        }
        send(client.ws, { type: 'subscribed', symbols: [...client.symbols], rejected });
        return;
    }

    for (const symbol of msg.symbols) {
        client.symbols.delete(symbol);
        subscribers.get(symbol)?.delete(client);
        if (subscribers.get(symbol)?.size === 0) subscribers.delete(symbol);
    }
    send(client.ws, { type: 'unsubscribed', symbols: [...client.symbols] });
}

/**
 * Attaches the /ws/market endpoint to an existing HTTP server. Other upgrade paths,
 * such as socket.io's, are left alone.
 */
export function attachMarketSocket(server: http.Server): WebSocketServer {
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
        const { pathname } = new URL(req.url || '/', 'http://localhost');
        if (pathname !== MARKET_WS_PATH) return;
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });

    wss.on('connection', (ws) => {
        const client: Client = {
            ws,
            authed: false,
            symbols: new Set(),
            authTimer: setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, 'auth timeout'), AUTH_TIMEOUT_MS),
        };
        ws.on('message', (data) => handleMessage(client, data.toString()));
        ws.on('close', () => removeClient(client));
        ws.on('error', (err) => logger.warn(`[marketSocket] client error: ${err.message}`));
    });

    logger.info(`[marketSocket] listening on ${MARKET_WS_PATH}`);
    return wss;
}

/** Test helper: number of open upstream ticker streams. */
export function openTickerStreamCount(): number {
    return openStreams.size;
}
