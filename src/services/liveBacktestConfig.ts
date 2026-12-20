/**
 * Backtest settings that match how live trading behaves, shared by /backtest, the
 * dashboard's Run backtest and the live qualification gate.
 *
 * Live opens at most one position per symbol (executeLiveSignal returns while one is
 * open), so a backtest of one symbol must not stack positions either: the engine's
 * maxOpenTrades counts positions across all symbols, and 3 let it hold three
 * positions of the same coin at once.
 */
import type { BacktestConfig } from '../types/strategy';

export const LIVE_BACKTEST_STAKE = 100;
export const LIVE_BACKTEST_FEE = 0.001;

export function liveBacktestConfig(options: {
    strategyName: string;
    timeframe: string;
    startDate: Date;
    endDate: Date;
    startingBalance: number;
}): BacktestConfig {
    return {
        strategy: options.strategyName,
        timerange: `${options.startDate.toISOString().slice(0, 10)}..${options.endDate.toISOString().slice(0, 10)}`,
        timeframe: options.timeframe,
        maxOpenTrades: 1,
        stakeAmount: LIVE_BACKTEST_STAKE,
        startingBalance: options.startingBalance,
        feeOpen: LIVE_BACKTEST_FEE,
        feeClose: LIVE_BACKTEST_FEE,
        enableProtections: false,
        dryRunWallet: options.startingBalance,
    };
}
