/**
 * Live entry signal from the same strategy code that /backtest runs.
 *
 * The decision uses only finished candles: the strategy's entry column on the
 * last closed candle, which is also the candle the backtest acts on. News can
 * veto an entry (BEARISH blocks a BUY) but never starts one.
 */
import { DataFrame, OHLCVCandle } from '../types/dataframe';
import { IStrategy } from '../types/strategy';
import { SignalResult } from './signalGenerator';

export type NewsSentiment = 'BULLISH' | 'BEARISH' | 'NEUTRAL' | null;

export interface LiveEntrySignalDeps {
    /** Finished candles only, oldest first. */
    fetchClosedCandles(symbol: string, timeframe: string, limit: number): Promise<OHLCVCandle[]>;
    /** Optional news filter; null means no opinion. */
    getNewsSentiment?(symbol: string): Promise<NewsSentiment>;
    now?(): number;
}

export interface LiveEntryDecision {
    action: 'BUY' | 'HOLD';
    reason: string;
    /** Open time of the closed candle the decision is based on. */
    candleTime?: number;
    enterTag?: string;
    newsSentiment?: NewsSentiment;
}

const TIMEFRAME_MS: Record<string, number> = {
    '1m': 60_000,
    '3m': 180_000,
    '5m': 300_000,
    '15m': 900_000,
    '30m': 1_800_000,
    '1h': 3_600_000,
    '2h': 7_200_000,
    '4h': 14_400_000,
    '6h': 21_600_000,
    '8h': 28_800_000,
    '12h': 43_200_000,
    '1d': 86_400_000,
};

export function timeframeToMs(timeframe: string): number {
    const ms = TIMEFRAME_MS[timeframe];
    if (!ms) throw new Error(`Unsupported strategy timeframe: ${timeframe}`);
    return ms;
}

export function candlesToDataFrame(candles: OHLCVCandle[]): DataFrame {
    return {
        open: candles.map((c) => c.open),
        high: candles.map((c) => c.high),
        low: candles.map((c) => c.low),
        close: candles.map((c) => c.close),
        volume: candles.map((c) => c.volume),
        date: candles.map((c) => c.date ?? new Date(c.timestamp)),
    };
}

export class LiveEntrySignalService {
    /** Last candle an entry was made on, per strategy+symbol: one entry per candle. */
    private readonly enteredCandles = new Map<string, number>();

    constructor(private readonly deps: LiveEntrySignalDeps) {}

    async evaluate(strategy: IStrategy, symbol: string): Promise<LiveEntryDecision> {
        const upper = symbol.toUpperCase();
        const timeframe = strategy.timeframe;
        const frameMs = timeframeToMs(timeframe);
        const needed = Math.max(strategy.startupCandleCount + 50, 300);
        const candles = await this.deps.fetchClosedCandles(upper, timeframe, needed);

        if (candles.length <= strategy.startupCandleCount) {
            return { action: 'HOLD', reason: `not enough closed ${timeframe} candles (${candles.length}/${strategy.startupCandleCount + 1})` };
        }

        const last = candles[candles.length - 1];
        const now = (this.deps.now ?? Date.now)();
        // The last closed candle must be the one that just finished (allow one
        // missed candle for clock skew and slow data); otherwise data is stale.
        if (last.timestamp + 3 * frameMs < now) {
            return { action: 'HOLD', reason: `candle data is stale (last ${new Date(last.timestamp).toISOString()})`, candleTime: last.timestamp };
        }
        if (last.timestamp + frameMs > now) {
            return { action: 'HOLD', reason: 'last candle has not closed yet', candleTime: last.timestamp };
        }

        const key = `${strategy.name}|${upper}`;
        if ((this.enteredCandles.get(key) ?? -1) >= last.timestamp) {
            return { action: 'HOLD', reason: 'already entered on this candle', candleTime: last.timestamp };
        }

        const metadata = { pair: upper, timeframe, stake_currency: 'USDT' };
        const frame = candlesToDataFrame(candles);
        const withIndicators = strategy.populateIndicators(frame, metadata) ?? frame;
        const withEntries = strategy.populateEntryTrend(withIndicators, metadata) ?? withIndicators;
        const index = candles.length - 1;
        const enterLong = (withEntries.enter_long as number[] | undefined)?.[index];
        const enterTag = (withEntries.enter_tag as string[] | undefined)?.[index] || undefined;

        if (enterLong !== 1) {
            return { action: 'HOLD', reason: `no ${strategy.name} long entry on the last closed candle`, candleTime: last.timestamp };
        }

        const newsSentiment = this.deps.getNewsSentiment ? await this.deps.getNewsSentiment(upper) : null;
        if (newsSentiment === 'BEARISH') {
            return {
                action: 'HOLD',
                reason: `${strategy.name} long entry vetoed: news sentiment BEARISH`,
                candleTime: last.timestamp,
                enterTag,
                newsSentiment,
            };
        }

        return {
            action: 'BUY',
            reason: `${strategy.name} long entry${enterTag ? ` (${enterTag})` : ''} on ${timeframe} candle ${new Date(last.timestamp).toISOString()}${newsSentiment ? `; news ${newsSentiment}` : ''}`,
            candleTime: last.timestamp,
            enterTag,
            newsSentiment,
        };
    }

    /** Call after an entry was placed, so the same candle never triggers a second one. */
    markEntered(strategy: IStrategy, symbol: string, candleTime: number): void {
        this.enteredCandles.set(`${strategy.name}|${symbol.toUpperCase()}`, candleTime);
    }

    /** SignalResult for RealTradingEngine: price, SL and TP come from the engine. */
    static toSignalResult(decision: LiveEntryDecision): SignalResult {
        return {
            action: decision.action,
            price: 0,
            stopLoss: 0,
            takeProfit: 0,
            confidence: 0.6,
            reason: decision.reason,
            text: decision.reason,
        };
    }
}
