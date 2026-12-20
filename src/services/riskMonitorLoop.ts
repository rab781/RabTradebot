import { db } from './databaseService';
import { binanceOrderService } from './binanceOrderService';
import { RealTradingEngine, realTradingEngine } from './realTradingEngine';
import { BinanceWebSocketService, ExecutionReportData } from './binanceWebSocketService';
import { connectionManager } from './connectionManager';
import { withLogContext } from '../utils/logger';
import {
    InMemoryRiskStateStore,
    LiveRiskGuard,
    liveRiskGuard,
    readLiveRiskLimits,
} from './liveRiskGuard';

export interface RiskMonitorConfig {
    pollIntervalMs: number;
    trailingStopPositive: number; // 0.01 = 1%
    /**
     * Profit from entry that arms the trailing stop (0.02 = +2%). Until then the
     * entry stop loss stands untouched, so a fresh trade is not cut at -1%.
     */
    trailingStopPositiveOffset: number;
    /** Drawdown limit for the default in-memory guard, used only when no guard is injected. */
    circuitBreakerDrawdownPct: number; // 0.15 = 15%
}

/** Which exits apply to a trade, from its strategy (see strategies/registry liveExitPolicy). */
export interface TradeExitPolicy {
    trailing: boolean;
    exitSignal: boolean;
}

export type TradeExitPolicyResolver = (trade: any) => TradeExitPolicy;

/** The strategy's exit signal for an open trade; null when there is no opinion. */
export type ExitSignalProvider = (trade: any) => Promise<{ exit: boolean; reason: string } | null>;

const DEFAULT_EXIT_POLICY: TradeExitPolicy = { trailing: true, exitSignal: false };

export type RiskAlertNotifier = (message: string, userId?: number) => Promise<void> | void;

/** Minimal strategy interface for signal generation on kline close */
export interface SignalStrategy {
    name: string;
    populateIndicators?: (data: any[]) => any[];
    populateEntryTrend?: (data: any[]) => { action?: 'BUY' | 'SELL' | 'HOLD'; confidence?: number; reason?: string } | null;
}

export type KlineSignalNotifier = (
    symbol: string,
    action: 'BUY' | 'SELL',
    confidence: number,
    reason: string,
) => Promise<void> | void;

interface TrailState {
    highestPrice?: number;
    lowestPrice?: number;
}

export class RiskMonitorLoop {
    private readonly engine: RealTradingEngine;
    private readonly config: RiskMonitorConfig;

    private isRunning = false;
    private timer: NodeJS.Timeout | null = null;
    private notifier?: RiskAlertNotifier;
    private trailState = new Map<string, TrailState>();
    private readonly riskGuard: Pick<LiveRiskGuard, 'evaluate'>;
    /** setInterval does not wait for an async tick; this stops two from overlapping. */
    private tickInFlight = false;
    private lastReconciliationSweepAt = 0;
    private readonly reconciliationSweepIntervalMs = 15_000;

    // ── F3-10/F3-11: WebSocket mode ────────────────────────────────────────────
    /** Symbols currently subscribed via WebSocket */
    private wsSymbols = new Set<string>();
    private wsService?: BinanceWebSocketService;
    /** Tracks symbols that have a kline-based signal subscription */
    private klineSignalSymbols = new Set<string>();

    private exitPolicyResolver?: TradeExitPolicyResolver;
    private exitSignalProvider?: ExitSignalProvider;

    constructor(
        engine: RealTradingEngine,
        config?: Partial<RiskMonitorConfig>,
        notifier?: RiskAlertNotifier,
        wsService?: BinanceWebSocketService,
        riskGuard?: Pick<LiveRiskGuard, 'evaluate'>,
    ) {
        this.engine = engine;
        this.notifier = notifier;
        this.wsService = wsService;
        this.config = {
            pollIntervalMs: 5000,
            trailingStopPositive: 0.01,
            trailingStopPositiveOffset: 0.02,
            circuitBreakerDrawdownPct: 0.15,
            ...config,
        };
        this.riskGuard = riskGuard ?? new LiveRiskGuard(new InMemoryRiskStateStore(), {
            maxDailyLossPct: readLiveRiskLimits().maxDailyLossPct,
            maxDrawdownPct: this.config.circuitBreakerDrawdownPct,
        });
    }

    setNotifier(notifier: RiskAlertNotifier): void {
        this.notifier = notifier;
    }

    setWsService(wsService: BinanceWebSocketService): void {
        this.wsService = wsService;
    }

    /** Per-trade exits from the trade's strategy (trailing on/off, signal exit). */
    setExitPolicyResolver(resolver: TradeExitPolicyResolver): void {
        this.exitPolicyResolver = resolver;
    }

    setExitSignalProvider(provider: ExitSignalProvider): void {
        this.exitSignalProvider = provider;
    }

    private exitPolicyFor(trade: any): TradeExitPolicy {
        try {
            return this.exitPolicyResolver?.(trade) ?? DEFAULT_EXIT_POLICY;
        } catch {
            return DEFAULT_EXIT_POLICY;
        }
    }

    // ── F3-10: WebSocket mode for real-time price updates ─────────────────────

    /**
     * Subscribe to real-time ticker stream for the given symbols.
     * Each price tick directly triggers SL/TP evaluation (no polling delay).
     * Falls back to REST polling if WebSocket is unavailable.
     */
    startWebSocket(symbols: string[]): void {
        if (!this.wsService) {
            withLogContext({ service: 'riskMonitorLoop' }).warn('No wsService set, cannot start WebSocket mode');
            return;
        }

        for (const symbol of symbols) {
            const symUpper = symbol.toUpperCase();
            if (this.wsSymbols.has(symUpper)) continue;
            this.wsSymbols.add(symUpper);

            this.wsService.subscribeTickerStream(symUpper, async (tick) => {
                if (!this.isRunning) return;
                try {
                    const trades = await db.getOpenLiveTrades();
                    const symbolTrades = trades.filter(
                        (t: any) => t.symbol.toUpperCase() === symUpper,
                    );
                    for (const trade of symbolTrades) {
                        const isPendingExecution = trade.status === 'LIVE_ENTRY_PENDING_RECONCILIATION'
                            || trade.status === 'LIVE_EXIT_PENDING_RECONCILIATION';
                        if (isPendingExecution) {
                            continue;
                        }
                        if (this.exitPolicyFor(trade).trailing) {
                            await this.updateTrailingStop(trade, tick.lastPrice);
                        }
                        await this.evaluateExitTriggers(trade, tick.lastPrice);
                    }
                } catch (err) {
                    withLogContext({ service: 'riskMonitorLoop', symbol: symUpper }).error(
                        { err, phase: 'ws_tick' },
                        'Risk monitor WebSocket tick error',
                    );
                }
            });
        }
    }

    /** Stop WebSocket subscriptions for all symbols */
    stopWebSocket(): void {
        if (!this.wsService) return;
        for (const sym of this.wsSymbols) {
            this.wsService.unsubscribe(sym);
        }
        this.wsSymbols.clear();
    }

    // ── F3-12: executionReport confirmation ───────────────────────────────────

    /**
     * Called when a User Data Stream `executionReport` event arrives for a FILLED order.
     * Syncs the trade status in DB without additional REST polling.
     */
    async handleExecutionReport(orderId: number, status: string): Promise<void> {
        if (status !== 'FILLED') return;
        // Legacy compatibility hook retained for the existing F3 contract.
        await (this.engine as any).confirmFill?.(orderId).catch(() => {});
    }

    /**
     * B4.2-R canonical User Data Stream reconciliation path. Binance events are
     * treated as a trigger; RealTradingEngine re-queries REST order status so
     * cumulative execution is idempotent and restart-safe.
     */
    async handleOrderExecutionReport(data: ExecutionReportData): Promise<void> {
        const status = String(data.status || '').toUpperCase();
        if (!['PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'CANCELLED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'REJECTED'].includes(status)) {
            return;
        }

        try {
            await (this.engine as any).reconcileOrderUpdate?.(data.orderId, data.symbol, status);
        } catch (error) {
            withLogContext({ service: 'riskMonitorLoop', symbol: data.symbol }).error(
                { err: error, orderId: data.orderId, status },
                'Live order executionReport reconciliation failed',
            );
        }
    }

    // ── F3-13: Auto-signal from kline close ───────────────────────────────────

    /**
     * Subscribe to kline close events. On each closed candle, evaluate strategy
     * and notify subscribers if a BUY/SELL signal is generated.
     */
    startKlineSignal(
        symbol: string,
        interval: string,
        strategy: SignalStrategy,
        signalNotifier: KlineSignalNotifier,
    ): void {
        if (!this.wsService) return;

        const symUpper = symbol.toUpperCase();
        const key = `${symUpper}_${interval}`;
        if (this.klineSignalSymbols.has(key)) return;
        this.klineSignalSymbols.add(key);

        this.wsService.subscribeKlineStream(symUpper, interval, async (kline) => {
            if (!kline.isClosed) return;

            try {
                // Use a minimal candle array for strategy evaluation
                const candles = [{
                    date: new Date(kline.closeTime),
                    open: kline.open,
                    high: kline.high,
                    low: kline.low,
                    close: kline.close,
                    volume: kline.volume,
                }];

                const enriched = strategy.populateIndicators?.(candles) ?? candles;
                const result = strategy.populateEntryTrend?.(enriched);

                if (result?.action === 'BUY' || result?.action === 'SELL') {
                    await db.logError({
                        level: 'INFO',
                        source: 'riskMonitorLoop.signal',
                        message: `Signal generated ${symUpper} ${result.action} conf=${(result.confidence ?? 0).toFixed(3)}`,
                        symbol: symUpper,
                        metadata: {
                            interval,
                            action: result.action,
                            confidence: result.confidence ?? 0,
                            reason: result.reason ?? '',
                            strategy: strategy.name,
                        },
                    });

                    await signalNotifier(
                        symUpper,
                        result.action,
                        result.confidence ?? 0,
                        result.reason ?? `${result.action} signal on ${interval} close`,
                    );
                    // Also notify connectionManager signal subscribers (F3-13)
                    connectionManager.notifySignalSubscribers(
                        symUpper,
                        result.action,
                        result.confidence ?? 0,
                        result.reason ?? '',
                    );
                }
            } catch (err) {
                withLogContext({ service: 'riskMonitorLoop', symbol: symUpper }).error(
                    { err, phase: 'kline_signal' },
                    'Risk monitor kline signal error',
                );
            }
        });
    }

    async start(): Promise<void> {
        if (this.isRunning) return;
        this.isRunning = true;

        // A transient REST failure on the first tick must not permanently disable
        // monitoring. Keep the loop active and schedule subsequent retries; an
        // existing LONG must remain risk-visible/manageable when connectivity
        // recovers.
        try {
            await this.tick();
        } catch (error) {
            withLogContext({ service: 'riskMonitorLoop' }).error(
                { err: error },
                'Initial risk monitor tick failed; polling remains scheduled',
            );
        }

        // stop() may have been called while the initial tick was in flight.
        if (!this.isRunning) return;

        this.timer = setInterval(() => {
            this.tick().catch((error) => {
                withLogContext({ service: 'riskMonitorLoop' }).error({ err: error }, 'Risk monitor tick error');
            });
        }, this.config.pollIntervalMs);

        withLogContext({ service: 'riskMonitorLoop' }).info(
            { pollIntervalMs: this.config.pollIntervalMs },
            'Risk monitor polling scheduled',
        );
    }

    stop(): void {
        this.isRunning = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    isActive(): boolean {
        return this.isRunning;
    }

    private async notify(message: string, userId?: number): Promise<void> {
        if (!this.notifier) return;
        await this.notifier(message, userId);
    }

    private async tick(): Promise<void> {
        if (!this.isRunning) return;
        // A slow tick (Binance retries, rate limiting) can outlast the poll
        // interval. A second concurrent tick would see the same open trade and
        // submit a second SELL, so skip instead.
        if (this.tickInFlight) return;
        this.tickInFlight = true;
        try {
            await this.runTick();
        } finally {
            this.tickInFlight = false;
        }
    }

    private async runTick(): Promise<void> {
        // REST fallback for missed WS events / process restarts. Keep this slower
        // than the price-risk loop to avoid unnecessary USER_DATA weight.
        const sweepDue = Date.now() - this.lastReconciliationSweepAt >= this.reconciliationSweepIntervalMs;
        if (sweepDue) {
            this.lastReconciliationSweepAt = Date.now();
            try {
                const recovery = await (this.engine as any).reconcilePendingOrders?.();
                const recoveryReady = (this.engine as any).isStartupRecoveryReady?.();
                if (recovery && recovery.failed === 0 && recoveryReady === false) {
                    (this.engine as any).markStartupRecoveryComplete?.();
                    withLogContext({ service: 'riskMonitorLoop' }).info(
                        { recovery },
                        'Startup reconciliation recovered; live execution gate opened',
                    );
                }
            } catch (error) {
                withLogContext({ service: 'riskMonitorLoop' }).error(
                    { err: error },
                    'Pending live-order reconciliation sweep failed',
                );
            }
        }

        const openTrades = await db.getOpenLiveTrades();
        if (openTrades.length === 0) {
            return;
        }

        // OPTIMIZATION: Fetch all prices once to avoid N+1 API calls for open trades
        const allPrices = await binanceOrderService.getAllPrices();

        // Users whose balances are moving this tick because an exit was sent.
        // Their equity is skipped until the next tick so a just-sold position is
        // not counted twice (in USDT and as a position).
        const usersWithExits = new Set<number>();

        // Keep the exchange-side stop in line with each trade's stop loss (it
        // follows the trailing stop with up to one sweep of delay), and pick up
        // stops Binance already executed. Same cadence as reconciliation.
        const closedByExchangeStop = new Set<string>();
        const syncProtectiveStop = (this.engine as any).syncProtectiveStop;
        if (sweepDue && typeof syncProtectiveStop === 'function') {
            for (const trade of openTrades) {
                if (trade.status === 'LIVE_ENTRY_PENDING_RECONCILIATION'
                    || trade.status === 'LIVE_EXIT_PENDING_RECONCILIATION') continue;
                try {
                    const result = await syncProtectiveStop.call(this.engine, trade.id);
                    if (result?.action === 'filled') {
                        closedByExchangeStop.add(trade.id);
                        usersWithExits.add(trade.userId);
                    }
                } catch (error) {
                    withLogContext({ service: 'riskMonitorLoop', symbol: trade.symbol }).error(
                        { err: error, tradeId: trade.id },
                        'Exchange stop sync failed; the bot keeps enforcing the stop itself',
                    );
                }
            }
        }

        for (const trade of openTrades) {
            if (closedByExchangeStop.has(trade.id)) continue;
            const symbol = trade.symbol.toUpperCase();
            const currentPrice = allPrices[symbol];

            if (currentPrice === undefined) {
                withLogContext({ service: 'riskMonitorLoop' }).warn(
                    { symbol },
                    'Current price not found for symbol during risk monitoring',
                );
                continue;
            }

            // Do not submit a second exit while Binance still owns an unresolved
            // entry/exit order. The exposure remains visible to monitoring and
            // circuit-breaker accounting until reconciliation resolves it.
            const isPendingExecution = trade.status === 'LIVE_ENTRY_PENDING_RECONCILIATION'
                || trade.status === 'LIVE_EXIT_PENDING_RECONCILIATION';

            if (isPendingExecution) continue;

            // One failing trade must not stop risk checks for the others.
            try {
                const policy = this.exitPolicyFor(trade);
                if (policy.trailing) await this.updateTrailingStop(trade, currentPrice);
                let exitSent = await this.evaluateExitTriggers(trade, currentPrice);
                // The strategy's own exit, on closed candles; checked at the
                // sweep cadence (the provider fetches at most once per candle).
                if (!exitSent && sweepDue && policy.exitSignal && this.exitSignalProvider) {
                    exitSent = await this.evaluateStrategyExit(trade, currentPrice);
                }
                if (exitSent) usersWithExits.add(trade.userId);
            } catch (error) {
                usersWithExits.add(trade.userId);
                withLogContext({ service: 'riskMonitorLoop', symbol }).error(
                    { err: error, tradeId: trade.id },
                    'Risk check failed for trade; continuing with the rest',
                );
            }
        }

        const userIds = [...new Set<number>(openTrades.map((t: any) => t.userId))];
        for (const userId of userIds) {
            if (usersWithExits.has(userId)) continue;
            try {
                await this.evaluateAccountRisk(
                    userId,
                    openTrades.filter((t: any) => t.userId === userId),
                    allPrices,
                );
            } catch (error) {
                withLogContext({ service: 'riskMonitorLoop', userId }).error(
                    { err: error },
                    'Account risk evaluation failed',
                );
            }
        }
    }

    private async updateTrailingStop(trade: any, currentPrice: number): Promise<void> {
        const tradeKey = trade.id;
        const state = this.trailState.get(tradeKey) || {};
        const side = trade.side === 'SELL' || trade.side === 'SHORT' ? 'short' : 'long';

        const trailingDelta = this.config.trailingStopPositive;
        const activationOffset = Math.max(0, this.config.trailingStopPositiveOffset);
        const currentStop = trade.stopLoss ?? 0;
        const entryPrice = Number(trade.entryPrice);
        // Small tolerance so an exact +2.0% arms despite floating-point error.
        const EPS = 1e-9;

        if (side === 'long') {
            const highestPrice = Math.max(state.highestPrice ?? entryPrice, currentPrice);
            state.highestPrice = highestPrice;
            const armed = entryPrice > 0 && highestPrice / entryPrice - 1 >= activationOffset - EPS;
            const candidateStop = highestPrice * (1 - trailingDelta);

            if (armed && candidateStop > currentStop) {
                await db.updateTradeRisk(trade.id, {
                    stopLoss: candidateStop,
                    notes: `TRAILING_UPDATE:${candidateStop}`,
                });
                await db.logError({
                    level: 'INFO',
                    source: 'riskMonitorLoop.trailing',
                    message: `Trailing stop updated ${trade.symbol} long ${currentStop.toFixed(6)} -> ${candidateStop.toFixed(6)}`,
                    userId: trade.userId,
                    symbol: trade.symbol,
                    metadata: {
                        tradeId: trade.id,
                        side,
                        currentPrice,
                        highestPrice,
                    },
                });
                trade.stopLoss = candidateStop;
            }
        } else {
            const lowestPrice = Math.min(state.lowestPrice ?? entryPrice, currentPrice);
            state.lowestPrice = lowestPrice;
            const armed = entryPrice > 0 && 1 - lowestPrice / entryPrice >= activationOffset - EPS;
            const candidateStop = lowestPrice * (1 + trailingDelta);

            if (armed && (currentStop <= 0 || candidateStop < currentStop)) {
                await db.updateTradeRisk(trade.id, {
                    stopLoss: candidateStop,
                    notes: `TRAILING_UPDATE:${candidateStop}`,
                });
                await db.logError({
                    level: 'INFO',
                    source: 'riskMonitorLoop.trailing',
                    message: `Trailing stop updated ${trade.symbol} short ${currentStop.toFixed(6)} -> ${candidateStop.toFixed(6)}`,
                    userId: trade.userId,
                    symbol: trade.symbol,
                    metadata: {
                        tradeId: trade.id,
                        side,
                        currentPrice,
                        lowestPrice,
                    },
                });
                trade.stopLoss = candidateStop;
            }
        }

        this.trailState.set(tradeKey, state);
    }

    /** Returns true when the strategy's exit signal closed this trade. */
    private async evaluateStrategyExit(trade: any, currentPrice: number): Promise<boolean> {
        const decision = await this.exitSignalProvider!(trade);
        if (!decision?.exit) return false;
        await db.logError({
            level: 'INFO',
            source: 'riskMonitorLoop.exitTrigger',
            message: `Strategy exit signal ${trade.symbol} at ${currentPrice.toFixed(6)}: ${decision.reason}`,
            userId: trade.userId,
            symbol: trade.symbol,
            metadata: { tradeId: trade.id, strategy: trade.strategyName, currentPrice },
        });
        await this.engine.executeExit(trade.id, 'strategy_exit_signal');
        await this.notify(`📉 Sinyal exit strategi ${trade.symbol} @ ${currentPrice.toFixed(4)}\n${decision.reason}`, trade.userId);
        this.trailState.delete(trade.id);
        return true;
    }

    /** Returns true when an exit was sent for this trade. */
    private async evaluateExitTriggers(trade: any, currentPrice: number): Promise<boolean> {
        const side = trade.side === 'SELL' || trade.side === 'SHORT' ? 'short' : 'long';
        const stopLoss = trade.stopLoss ?? 0;
        const takeProfit = trade.takeProfit ?? 0;

        const stopTriggered = side === 'long'
            ? stopLoss > 0 && currentPrice <= stopLoss
            : stopLoss > 0 && currentPrice >= stopLoss;

        const takeProfitTriggered = side === 'long'
            ? takeProfit > 0 && currentPrice >= takeProfit
            : takeProfit > 0 && currentPrice <= takeProfit;

        if (stopTriggered) {
            await db.logError({
                level: 'INFO',
                source: 'riskMonitorLoop.exitTrigger',
                message: `Stop loss triggered ${trade.symbol} at ${currentPrice.toFixed(6)}`,
                userId: trade.userId,
                symbol: trade.symbol,
                metadata: {
                    tradeId: trade.id,
                    side,
                    stopLoss,
                    currentPrice,
                },
            });
            await this.engine.executeExit(trade.id, 'stop_loss_triggered');
            await this.notify(`🛑 Stop loss triggered for ${trade.symbol} @ ${currentPrice.toFixed(4)}`, trade.userId);
            this.trailState.delete(trade.id);
            return true;
        }

        if (takeProfitTriggered) {
            await db.logError({
                level: 'INFO',
                source: 'riskMonitorLoop.exitTrigger',
                message: `Take profit triggered ${trade.symbol} at ${currentPrice.toFixed(6)}`,
                userId: trade.userId,
                symbol: trade.symbol,
                metadata: {
                    tradeId: trade.id,
                    side,
                    takeProfit,
                    currentPrice,
                },
            });
            await this.engine.executeExit(trade.id, 'take_profit_triggered');
            await this.notify(`🎯 Take profit reached for ${trade.symbol} @ ${currentPrice.toFixed(4)}`, trade.userId);
            this.trailState.delete(trade.id);
            return true;
        }
        return false;
    }

    /**
     * Daily-loss limit and circuit breaker on mark-to-market equity (USDT plus
     * open positions at current prices). The guard persists its state and halts
     * new entries; this loop also closes open positions while the drawdown limit
     * stays breached.
     */
    private async evaluateAccountRisk(
        userId: number,
        userTrades: any[],
        prices: Record<string, number>,
    ): Promise<void> {
        let positionsValue = 0;
        for (const trade of userTrades) {
            const quantity = Number(trade.quantity ?? 0);
            if (!(quantity > 0)) continue;
            const price = prices[String(trade.symbol).toUpperCase()];
            if (!(price > 0)) {
                // Valuing the position at zero would fake a loss and could trip
                // the breaker; wait for a tick with a price instead.
                withLogContext({ service: 'riskMonitorLoop', userId, symbol: trade.symbol }).warn(
                    'No price for an open position; account risk check skipped this tick',
                );
                return;
            }
            positionsValue += quantity * price;
        }

        const balances = await binanceOrderService.getAccountBalance();
        const usdt = balances
            .filter((b) => b.asset === 'USDT')
            .reduce((sum, b) => sum + (Number(b.free) || 0) + (Number(b.locked) || 0), 0);
        const equity = usdt + positionsValue;
        if (!(equity > 0)) return;

        const evaluation = await this.riskGuard.evaluate(userId, equity);

        if (evaluation.newlyHalted && evaluation.halt?.reason === 'daily_loss') {
            await this.notify(
                `⛔ Batas rugi harian tercapai (${(evaluation.dailyLossPct * 100).toFixed(2)}%). ` +
                    `Entry baru dihentikan sampai 00:00 UTC. Posisi terbuka tetap dipantau.`,
                userId,
            );
            await db.logError({
                level: 'WARN',
                source: 'riskMonitorLoop.dailyLoss',
                message: `Daily loss limit reached ${(evaluation.dailyLossPct * 100).toFixed(3)}%`,
                userId,
                metadata: { ...evaluation },
            });
        }

        if (!evaluation.drawdownBreached) return;

        if (evaluation.newlyHalted) {
            await this.notify(
                `🚨 CIRCUIT BREAKER aktif (drawdown ${(evaluation.drawdownPct * 100).toFixed(2)}%). ` +
                    `Menutup semua posisi live dan menghentikan entry baru sampai /livetrade resume.`,
                userId,
            );
            await db.logError({
                level: 'WARN',
                source: 'riskMonitorLoop.circuitBreaker',
                message: `Circuit breaker activated drawdown=${(evaluation.drawdownPct * 100).toFixed(3)}%`,
                userId,
                metadata: { ...evaluation },
            });
        }

        const openTrades = await db.getOpenLiveTrades(userId);
        // Sequential: each exit reads balances and submits an order.
        for (const trade of openTrades) {
            try {
                await this.engine.executeExit(trade.id, 'circuit_breaker');
            } catch (error) {
                await db.logError({
                    level: 'ERROR',
                    source: 'risk_monitor_loop',
                    message: `Failed to close trade ${trade.id} during circuit breaker: ${(error as Error).message}`,
                    userId,
                    symbol: trade.symbol,
                });
            }
        }
    }
}

export const riskMonitorLoop = new RiskMonitorLoop(
    realTradingEngine,
    undefined,
    undefined,
    undefined,
    liveRiskGuard,
);
