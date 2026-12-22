// eslint-disable-next-line @typescript-eslint/no-var-requires
const BinanceFactory = require('node-binance-api');
import { VolumeAnalysis, SupportResistance, Candle, TimeFrame } from '../types/trading';
import { PublicCryptoService } from './publicCryptoService';
import { logger } from '../utils/logger';
import { svcLine } from '../utils/serviceLog';

/** F9-2: below this many candles, support/resistance is not meaningful. */
export const MIN_SR_CANDLES = 30;

/** F9-2: throws a descriptive error when there is too little data for S/R detection. */
export function assertEnoughCandles(count: number, minimum: number = MIN_SR_CANDLES): void {
    if (count < minimum) {
        throw new Error(`Insufficient data: only ${count} candles available, minimum ${minimum} required`);
    }
}

export class AdvancedAnalyzer {
    private binance: any;
    private publicService: PublicCryptoService;
    private usePublicOnly: boolean = false;

    constructor() {
        // Initialize public service first
        this.publicService = new PublicCryptoService();

        // Try to initialize private API, but don't fail if it doesn't work
        try {
            if (process.env.BINANCE_API_KEY && process.env.BINANCE_API_SECRET) {
                this.binance = new BinanceFactory({
                    APIKEY: process.env.BINANCE_API_KEY,
                    APISECRET: process.env.BINANCE_API_SECRET,
                });
                logger.info(svcLine('AdvancedAnalyzer', 'INIT', 'private API ready'));
            } else {
                logger.info(svcLine('AdvancedAnalyzer', 'INIT', 'no API credentials, public API only'));
                this.usePublicOnly = true;
            }
        } catch (error) {
            logger.warn({ err: error }, svcLine('AdvancedAnalyzer', 'INIT_ERROR', 'private API failed, public API only'));
            this.usePublicOnly = true;
        }
    }

    async analyzeVolume(symbol: string): Promise<VolumeAnalysis> {
        const startedAt = Date.now();
        logger.info(svcLine('AdvancedAnalyzer', 'VOLUME_START', symbol));

        try {
            // Prefer public API to avoid 403 errors
            let ticker: any;
            let trades: any[];

            if (this.usePublicOnly) {
                logger.info(svcLine('AdvancedAnalyzer', 'VOLUME_SOURCE', `${symbol} public only`));
                [ticker, trades] = await Promise.all([
                    this.publicService.get24hrTicker(symbol),
                    this.publicService.getRecentTrades(symbol, 500),
                ]);
            } else {
                try {
                    // Try public API first (more reliable)
                    logger.info(svcLine('AdvancedAnalyzer', 'VOLUME_SOURCE', `${symbol} public first`));
                    [ticker, trades] = await Promise.all([
                        this.publicService.get24hrTicker(symbol),
                        this.publicService.getRecentTrades(symbol, 500),
                    ]);
                    logger.info(
                        svcLine('AdvancedAnalyzer', 'VOLUME_SOURCE', `${symbol} public ok`)
                    );
                } catch (publicApiError) {
                    logger.info(
                        svcLine('AdvancedAnalyzer', 'VOLUME_SOURCE', `${symbol} public failed, trying private`)
                    );
                    // Fallback to private API
                    [ticker, trades] = await Promise.all([
                        this.retryApiCall(async () => await this.binance.prevDay(symbol), 2),
                        this.retryApiCall(async () => await this.binance.trades(symbol), 2),
                    ]);

                    logger.info(
                        svcLine('AdvancedAnalyzer', 'VOLUME_SOURCE', `${symbol} private ok`)
                    );
                }
            }

            logger.info(
                svcLine('AdvancedAnalyzer', 'VOLUME_DATA', `${symbol} ${trades.length} trades in ${Date.now() - startedAt}ms`)
            );

            // Calculate volume metrics
            const volumeChange24h = parseFloat(ticker.priceChangePercent);
            const baseVolume = parseFloat(ticker.volume);

            // Calculate average volume from recent trades
            const avgVolume =
                trades.reduce((acc: number, trade: any) => acc + parseFloat(trade.qty), 0) /
                trades.length;
            const unusualVolume = baseVolume > avgVolume * 2;

            // Generate recommendation based on volume and price action
            let recommendation = 'NEUTRAL';
            if (unusualVolume && volumeChange24h > 0) {
                recommendation = 'STRONG BUY - High volume with price increase';
            } else if (unusualVolume && volumeChange24h < 0) {
                recommendation = 'STRONG SELL - High volume with price decrease';
            }

            return {
                symbol,
                volumeChange24h,
                volumeRank: baseVolume > avgVolume ? 1 : 2,
                unusualVolume,
                recommendation,
            };
        } catch (error: any) {
            logger.error({ err: error }, svcLine('AdvancedAnalyzer', 'VOLUME_ERROR', symbol));
            // Keep /analyze usable even when exchange APIs are temporarily unavailable.
            return {
                symbol,
                volumeChange24h: 0,
                volumeRank: 0,
                unusualVolume: false,
                recommendation: `NEUTRAL - volume data unavailable (${error.message || 'Unknown error'})`,
            };
        }
    }
    async findSupportResistance(symbol: string): Promise<SupportResistance> {
        logger.info(svcLine('AdvancedAnalyzer', 'SR_START', symbol));

        try {
            // Prefer public API first for reliability and consistency
            let candles: any[];

            try {
                logger.info(svcLine('AdvancedAnalyzer', 'SR_SOURCE', `${symbol} public first`));
                candles = await this.publicService.getCandlestickData(symbol, '4h', 100);
            } catch (publicError) {
                logger.warn(
                    svcLine('AdvancedAnalyzer', 'SR_SOURCE', `${symbol} public failed, trying private`)
                );
                // Fallback to private API with retry
                candles = await this.retryApiCall(async () => {
                    return await this.binance.candlesticks(symbol, '4h', { limit: 100 });
                });
            }

            if (!candles || !Array.isArray(candles) || candles.length === 0) {
                throw new Error('No candle data available');
            }

            logger.info(svcLine('AdvancedAnalyzer', 'CANDLES', `${symbol} ${candles.length}`));
            assertEnoughCandles(candles.length);

            const prices = candles
                .map((candle: any) => ({
                    high: parseFloat(candle[2]),
                    low: parseFloat(candle[3]),
                    close: parseFloat(candle[4]),
                }))
                .filter((p) => !isNaN(p.close)); // Filter out invalid data

            if (prices.length === 0) {
                throw new Error('No valid price data extracted');
            }

            // Find support levels (look for price bounces)
            const supports = this.findLevels(prices, 'support');

            // Find resistance levels (look for price rejections)
            const resistances = this.findLevels(prices, 'resistance');

            // Get current price safely
            const lastPrice = prices[prices.length - 1];
            if (!lastPrice) {
                throw new Error('Latest price data is missing');
            }
            const currentPrice = lastPrice.close;

            // Find nearest levels
            const nearestSupport = this.findNearestLevel(currentPrice, supports, 'below');
            const nearestResistance = this.findNearestLevel(currentPrice, resistances, 'above');

            return {
                symbol,
                supports,
                resistances,
                currentPrice,
                nearestSupport,
                nearestResistance,
            };
        } catch (error: any) {
            logger.error({ err: error }, svcLine('AdvancedAnalyzer', 'SR_ERROR', symbol));
            // Return zero values instead of crashing
            return {
                symbol,
                supports: [],
                resistances: [],
                currentPrice: 0,
                nearestSupport: 0,
                nearestResistance: 0,
            };
        }
    }

    private findLevels(prices: any[], type: 'support' | 'resistance'): number[] {
        const levels: number[] = [];
        const sensitivity = 0.02; // 2% price difference threshold

        for (let i = 1; i < prices.length - 1; i++) {
            const prev = prices[i - 1];
            const curr = prices[i];
            const next = prices[i + 1];

            if (type === 'support' && curr.low < prev.low && curr.low < next.low) {
                levels.push(curr.low);
            } else if (type === 'resistance' && curr.high > prev.high && curr.high > next.high) {
                levels.push(curr.high);
            }
        }

        // Remove duplicate levels (within sensitivity range)
        return this.consolidateLevels(levels, sensitivity);
    }

    private consolidateLevels(levels: number[], sensitivity: number): number[] {
        const consolidated: number[] = [];
        levels.sort((a, b) => a - b);

        for (const level of levels) {
            const shouldAdd = !consolidated.some(
                (existing) => Math.abs((level - existing) / existing) < sensitivity
            );
            if (shouldAdd) {
                consolidated.push(level);
            }
        }

        return consolidated;
    }

    private findNearestLevel(
        price: number,
        levels: number[],
        direction: 'above' | 'below'
    ): number {
        if (levels.length === 0) return 0;

        if (direction === 'below') {
            return Math.max(...levels.filter((level) => level < price), 0);
        } else {
            return Math.min(...levels.filter((level) => level > price), Infinity);
        }
    }
    async analyzeMultipleTimeframes(symbol: string): Promise<string> {
        logger.info(svcLine('AdvancedAnalyzer', 'MTF_START', symbol));

        try {
            const timeframes: TimeFrame[] = ['15m', '1h', '4h', '1d'];
            let analysis = `Multiple Timeframe Analysis for ${symbol}:\n`;

            const timeframeResults = await Promise.all(
                timeframes.map(async (timeframe) => {
                    logger.info(svcLine('AdvancedAnalyzer', 'TF_START', `${symbol} ${timeframe}`));
                    // F9-14: public cached path first; the private API is only a fallback.
                    let candles: any[];
                    try {
                        candles = await this.publicService.getCandlestickData(symbol, timeframe, 30);
                    } catch (publicError) {
                        candles = await this.retryApiCall(async () => {
                            return await this.binance.candlesticks(symbol, timeframe, { limit: 30 });
                        });
                    }
                    const trend = this.determineTrend(candles);
                    return `${timeframe}: ${trend}\n`;
                })
            );

            analysis += timeframeResults.join('');

            return analysis;
        } catch (error: any) {
            logger.error({ err: error }, svcLine('AdvancedAnalyzer', 'MTF_ERROR', symbol));
            throw new Error(
                `Failed to analyze timeframes for ${symbol}: ${error.message || 'Unknown error'}`
            );
        }
    }

    private determineTrend(candles: any[]): string {
        const closes = candles.map((candle) => parseFloat(candle[4]));
        const sma20 = this.calculateSMA(closes, 20);
        const lastClose = closes[closes.length - 1];
        const lastSMA = sma20[sma20.length - 1];

        if (lastClose > lastSMA) {
            return '📈 Bullish - Price above SMA20';
        } else if (lastClose < lastSMA) {
            return '📉 Bearish - Price below SMA20';
        }
        return '↔️ Sideways - Price near SMA20';
    }

    private calculateSMA(data: number[], period: number): number[] {
        const len = data.length;
        if (len < period) return [];

        const sma: number[] = new Array<number>(len - period + 1);
        let sum = 0;

        // Calculate initial window sum
        for (let i = 0; i < period; i++) {
            sum += data[i];
        }
        sma[0] = sum / period;

        // Sliding window
        for (let i = period; i < len; i++) {
            sum = sum - data[i - period] + data[i];
            sma[i - period + 1] = sum / period;
        }

        return sma;
    }

    private async retryApiCall<T>(apiCall: () => Promise<T>, maxRetries: number = 3): Promise<T> {
        let lastError: any;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                logger.info(svcLine('AdvancedAnalyzer', 'PRIVATE_ATTEMPT', `${attempt}/${maxRetries}`));
                const result = await apiCall();
                if (attempt > 1) {
                    logger.info(svcLine('AdvancedAnalyzer', 'PRIVATE_OK', `attempt ${attempt}`));
                }
                return result;
            } catch (error: any) {
                lastError = error;
                logger.error({ err: error }, svcLine('AdvancedAnalyzer', 'PRIVATE_FAIL', `attempt ${attempt}/${maxRetries}`));

                if (attempt < maxRetries) {
                    const delay = Math.pow(2, attempt) * 1000; // Exponential backoff
                    logger.info(svcLine('AdvancedAnalyzer', 'PRIVATE_RETRY', `in ${delay}ms`));
                    await new Promise((resolve) => setTimeout(resolve, delay));
                }
            }
        }

        logger.error(svcLine('AdvancedAnalyzer', 'PRIVATE_FAILED', `${maxRetries} attempts`));
        throw lastError;
    }
}
