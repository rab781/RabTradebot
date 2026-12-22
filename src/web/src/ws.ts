// F8-15: live prices from the bot's /ws/market endpoint, with exponential-backoff reconnect.
import { getToken } from './api';

export interface TickerMessage {
    type: 'ticker';
    symbol: string;
    price: number;
    change24h: number;
    volume: number;
}

type TickerListener = (msg: TickerMessage) => void;
type StateListener = (state: 'connecting' | 'live' | 'offline') => void;

const MAX_BACKOFF_MS = 30_000;
const UNAUTHORIZED = 4401;

export class MarketSocket {
    private ws: WebSocket | null = null;
    private symbols = new Set<string>();
    private readonly wanted = new Map<string, string[]>();
    private state: 'connecting' | 'live' | 'offline' = 'offline';
    private attempt = 0;
    private retryTimer: number | null = null;
    private stopped = true;
    private readonly tickerListeners = new Set<TickerListener>();
    private readonly stateListeners = new Set<StateListener>();

    onTicker(fn: TickerListener): () => void {
        this.tickerListeners.add(fn);
        return () => this.tickerListeners.delete(fn);
    }

    /** Calls `fn` with the current state at once, then on every change. */
    onState(fn: StateListener): () => void {
        this.stateListeners.add(fn);
        fn(this.state);
        return () => this.stateListeners.delete(fn);
    }

    /**
     * Replaces the symbols one owner watches; the socket follows the union of all owners.
     * Opens the socket when there is something to watch.
     */
    watch(owner: string, symbols: string[]): void {
        this.wanted.set(owner, symbols);
        const next = new Set([...this.wanted.values()].flat().map((s) => s.toUpperCase()));
        const same = next.size === this.symbols.size && [...next].every((s) => this.symbols.has(s));
        if (same) return;
        const removed = [...this.symbols].filter((s) => !next.has(s));
        const added = [...next].filter((s) => !this.symbols.has(s));
        this.symbols = next;

        if (next.size === 0) {
            this.stop();
            return;
        }
        if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
            this.start();
            return;
        }
        if (this.ws.readyState === WebSocket.OPEN) {
            if (removed.length) this.send({ type: 'unsubscribe', symbols: removed });
            if (added.length) this.send({ type: 'subscribe', symbols: added });
        }
    }

    stop(): void {
        this.stopped = true;
        if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.ws?.close();
        this.ws = null;
        this.emitState('offline');
    }

    private start(): void {
        const token = getToken();
        if (!token) return;
        this.stopped = false;
        this.emitState('connecting');
        const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${scheme}://${window.location.host}/ws/market`);
        this.ws = ws;

        ws.addEventListener('open', () => {
            this.send({ type: 'auth', token });
        });
        ws.addEventListener('message', (event) => {
            let msg: { type?: string; ok?: boolean; symbol?: string; price?: number };
            try {
                msg = JSON.parse(String(event.data));
            } catch {
                return;
            }
            if (msg.type === 'auth' && msg.ok) {
                this.attempt = 0;
                this.emitState('live');
                if (this.symbols.size) this.send({ type: 'subscribe', symbols: [...this.symbols] });
            } else if (msg.type === 'ticker' && typeof msg.symbol === 'string' && Number.isFinite(msg.price)) {
                for (const fn of this.tickerListeners) fn(msg as TickerMessage);
            }
        });
        ws.addEventListener('close', (event) => {
            if (this.ws !== ws) return;
            this.ws = null;
            this.emitState('offline');
            // A rejected token will not get better by retrying.
            if (!this.stopped && event.code !== UNAUTHORIZED) this.scheduleReconnect();
        });
    }

    private scheduleReconnect(): void {
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt);
        this.attempt += 1;
        this.retryTimer = window.setTimeout(() => {
            this.retryTimer = null;
            if (!this.stopped && this.symbols.size) this.start();
        }, delay);
    }

    private send(payload: unknown): void {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
    }

    private emitState(state: 'connecting' | 'live' | 'offline'): void {
        this.state = state;
        for (const fn of this.stateListeners) fn(state);
    }
}

export const marketSocket = new MarketSocket();
