/**
 * /subscribe: tells a user when the live strategy opens or closes a trade on a symbol.
 *
 * Checked on closed candles of the strategy's own timeframe, the only one it was tested on.
 * It only sends messages; it never places an order.
 */
import { OHLCVCandle } from '../types/dataframe';
import { IStrategy } from '../types/strategy';
import { logger } from '../utils/logger';
import { candlesToDataFrame, timeframeToMs } from './liveEntrySignal';
import { PreferenceStore } from './liveSessionMemory';

const KEY = 'signal_subscriptions';
const CHECK_INTERVAL_MS = 60_000;
/** A clock running slightly fast must not judge a candle before it has closed. */
const SETTLE_MS = 30_000;
/** Long enough for the replay below to see where the current trade started. */
const CANDLES = 1000;
export const MAX_SUBSCRIPTIONS = 10;

/** Symbol to the open time of the last candle that was handled for this user. */
type Subscriptions = Record<string, number>;

export interface StrategySignal {
    action: 'BUY' | 'SELL' | null;
    price: number;
    candleTime: number;
}

/**
 * Replays the strategy's entries and exits, so a trend that keeps breaking out is one BUY,
 * and a SELL is reported only when there was a BUY before it.
 */
export function signalOnLastCandle(strategy: IStrategy, symbol: string, candles: OHLCVCandle[]): StrategySignal {
    const metadata = { pair: symbol, timeframe: strategy.timeframe, stake_currency: 'USDT' };
    let frame = candlesToDataFrame(candles);
    frame = strategy.populateIndicators(frame, metadata) ?? frame;
    frame = strategy.populateEntryTrend(frame, metadata) ?? frame;
    frame = strategy.populateExitTrend(frame, metadata) ?? frame;
    const enter = frame.enter_long as number[];
    const exit = frame.exit_long as number[];

    let inTrade = false;
    let action: StrategySignal['action'] = null;
    for (let i = strategy.startupCandleCount; i < candles.length; i++) {
        action = null;
        if (inTrade && exit[i] === 1) {
            inTrade = false;
            action = 'SELL';
        } else if (!inTrade && enter[i] === 1) {
            inTrade = true;
            action = 'BUY';
        }
    }
    const last = candles[candles.length - 1];
    return { action, price: last.close, candleTime: last.timestamp };
}

export function formatSignalAlert(symbol: string, strategy: IStrategy, signal: StrategySignal): string {
    const closed = new Date(signal.candleTime + timeframeToMs(strategy.timeframe)).toISOString().slice(0, 16).replace('T', ' ');
    const meaning = signal.action === 'BUY' ? 'Strategi membuka posisi beli.' : 'Strategi menutup posisi belinya.';
    return (
        `${signal.action === 'BUY' ? '🟢' : '🔴'} SINYAL ${signal.action} — ${symbol}\n\n` +
        `${meaning}\n` +
        `Harga penutupan: ${signal.price}\n` +
        `Candle ${strategy.timeframe} ditutup ${closed} UTC\n` +
        `Strategi: ${strategy.name}\n\n` +
        `Ini hanya pemberitahuan; tidak ada order yang dibuat.\n` +
        `Berhenti: /unsubscribe ${symbol}`
    );
}

export interface SignalAlertDeps {
    strategy: IStrategy;
    store: PreferenceStore;
    fetchCandles(symbol: string, timeframe: string, limit: number): Promise<OHLCVCandle[]>;
    /** Resolves to false when the message could not be sent now. */
    send(userId: number, message: string): Promise<boolean>;
    now?(): number;
}

export class SignalAlertService {
    private readonly users = new Map<number, Subscriptions>();
    private timer: NodeJS.Timeout | null = null;
    private checking = false;

    constructor(private readonly deps: SignalAlertDeps) {}

    /** Loads saved subscriptions and starts checking. */
    async start(): Promise<void> {
        if (this.timer) return;
        this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
        this.timer.unref?.();
        for (const { userId, value } of await this.deps.store.getUsersByPreferenceKey(KEY)) {
            try {
                // A subscription made while this was loading is newer than the saved one.
                this.users.set(userId, { ...JSON.parse(value), ...this.users.get(userId) });
            } catch {
                logger.warn(`Ignored unreadable signal subscriptions of user ${userId}`);
            }
        }
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    list(userId: number): string[] {
        return Object.keys(this.users.get(userId) ?? {});
    }

    /** Starts with the next candle to close. Throws when the symbol has no usable data. */
    async subscribe(userId: number, symbol: string): Promise<{ nextCheckAt: Date }> {
        const subs = this.users.get(userId) ?? {};
        if (!(symbol in subs) && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) {
            throw new Error(`Maksimal ${MAX_SUBSCRIPTIONS} symbol. Hentikan salah satu dengan /unsubscribe.`);
        }
        const candles = await this.closedCandles(symbol);
        if (candles.length <= this.deps.strategy.startupCandleCount) {
            throw new Error(`Data ${symbol} belum cukup untuk strategi ini.`);
        }
        const lastClosed = this.lastClosedCandle();
        await this.save(userId, { ...this.users.get(userId), [symbol]: lastClosed });
        return { nextCheckAt: new Date(lastClosed + 2 * timeframeToMs(this.deps.strategy.timeframe)) };
    }

    /** False when the user was not subscribed to this symbol. */
    async unsubscribe(userId: number, symbol: string): Promise<boolean> {
        const { [symbol]: known, ...rest } = this.users.get(userId) ?? {};
        if (known === undefined) return false;
        await this.save(userId, rest);
        return true;
    }

    /** Handles the last closed candle for every subscription that has not seen it yet. */
    async check(): Promise<void> {
        if (this.checking) return;
        this.checking = true;
        try {
            const target = this.lastClosedCandle();
            const waiting = new Map<string, number[]>();
            for (const [userId, subs] of this.users) {
                for (const [symbol, seen] of Object.entries(subs)) {
                    if (seen < target) waiting.set(symbol, [...(waiting.get(symbol) ?? []), userId]);
                }
            }
            for (const [symbol, userIds] of waiting) {
                try {
                    await this.checkSymbol(symbol, userIds, target);
                } catch (error) {
                    logger.warn({ err: error, symbol }, 'Signal alert check failed; trying again in a minute');
                }
            }
        } finally {
            this.checking = false;
        }
    }

    private async checkSymbol(symbol: string, userIds: number[], target: number): Promise<void> {
        const candles = await this.closedCandles(symbol);
        // Binance can serve the new candle a moment late: leave it for the next check.
        if (candles.length <= this.deps.strategy.startupCandleCount || candles[candles.length - 1].timestamp !== target) return;

        const signal = signalOnLastCandle(this.deps.strategy, symbol, candles);
        for (const userId of userIds) {
            if (signal.action && !(await this.deps.send(userId, formatSignalAlert(symbol, this.deps.strategy, signal)))) continue;
            const subs = this.users.get(userId);
            // The user may have unsubscribed while the message was being sent.
            if (subs && symbol in subs) await this.save(userId, { ...subs, [symbol]: target });
        }
    }

    private async save(userId: number, subs: Subscriptions): Promise<void> {
        this.users.set(userId, subs);
        await this.deps.store.setUserPreference(userId, KEY, JSON.stringify(subs));
    }

    private lastClosedCandle(): number {
        const frame = timeframeToMs(this.deps.strategy.timeframe);
        return Math.floor((this.now() - SETTLE_MS) / frame) * frame - frame;
    }

    private async closedCandles(symbol: string): Promise<OHLCVCandle[]> {
        const { timeframe } = this.deps.strategy;
        const lastClosed = this.lastClosedCandle();
        return (await this.deps.fetchCandles(symbol, timeframe, CANDLES)).filter((c) => c.timestamp <= lastClosed);
    }

    private now(): number {
        return (this.deps.now ?? Date.now)();
    }
}
