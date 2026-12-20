/** How live trading applies a strategy's exit settings. No strategy imports, so the engine can use it cheaply. */
import { IStrategy } from '../types/strategy';

export interface LiveExitPolicy {
    /** Set a take-profit price at entry (strategy has a ROI target). */
    takeProfit: boolean;
    /** Let the risk monitor trail the stop loss. */
    trailing: boolean;
    /** Close on the strategy's own exit signal (closed candles). */
    exitSignal: boolean;
}

/**
 * How live trading applies a strategy's exits, so it does what the backtest of
 * that strategy did. Unknown strategies keep the previous live behaviour
 * (TP and trailing on, no signal exit).
 */
export function liveExitPolicy(strategy: IStrategy | undefined): LiveExitPolicy {
    if (!strategy) return { takeProfit: true, trailing: true, exitSignal: false };
    return {
        takeProfit: Object.keys(strategy.minimalRoi || {}).length > 0,
        trailing: strategy.trailingStop !== false,
        exitSignal: strategy.useExitSignal === true,
    };
}
