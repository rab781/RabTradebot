/**
 * Prediction Verification Service
 * Automatically verifies ML predictions after time has passed
 */

import { db } from './databaseService';
import { PublicCryptoService } from './publicCryptoService';
import { logger } from '../utils/logger';
import { DOWN_THRESHOLD, UP_THRESHOLD } from '../ml/simpleGRUModel';

const HOUR_MS = 3_600_000;
const MAX_HOURS_BACK = 990;

export class PredictionVerificationService {
    private publicCrypto: PublicCryptoService;
    private intervalId: NodeJS.Timeout | null = null;
    private verificationInterval = 3600000; // 1 hour

    constructor() {
        this.publicCrypto = new PublicCryptoService();
    }

    /**
     * Start automatic prediction verification
     */
    start() {
        if (this.intervalId) {
            logger.info('⚠️ Prediction verification already running');
            return;
        }

        logger.info('🔍 Starting prediction verification service...');
        
        // Run immediately
        this.verifyPredictions();

        // Then run every hour
        this.intervalId = setInterval(() => {
            this.verifyPredictions();
        }, this.verificationInterval);
    }

    /**
     * Stop verification service
     */
    stop() {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
            logger.info('⏹️ Prediction verification service stopped');
        }
    }

    /**
     * Verify all unverified predictions
     */
    async verifyPredictions() {
        try {
            // Get predictions older than 1 hour that haven't been verified
            const predictions = await db.getUnverifiedPredictions();

            if (predictions.length === 0) {
                logger.info('✅ No predictions to verify');
                return;
            }

            logger.info(`🔍 Verifying ${predictions.length} predictions...`);

            let verified = 0;
            let errors = 0;

            for (const prediction of predictions) {
                try {
                    await this.verifyPrediction(prediction);
                    verified++;
                } catch (error) {
                    logger.error({ err: error }, `Failed to verify prediction ${prediction.id}:`);
                    errors++;
                }
            }

            logger.info(`✅ Verified ${verified} predictions (${errors} errors)`);
        } catch (error) {
            logger.error({ err: error }, 'Prediction verification error:');
            await db.logError({
                level: 'ERROR',
                source: 'prediction_verification',
                message: `Verification failed: ${(error as Error).message}`,
                stackTrace: (error as Error).stack
            });
        }
    }

    /**
     * Verify a single prediction
     */
    private async verifyPrediction(prediction: any) {
        try {
            // Judge every prediction on the one candle it was about: the hour in which it was made.
            // Checking the price at the time of the check would depend on when the bot happened to run.
            const now = Date.now();
            const target = Math.floor(new Date(prediction.predictionTime).getTime() / HOUR_MS) * HOUR_MS;
            const hoursBack = Math.ceil((now - target) / HOUR_MS);
            if (hoursBack > MAX_HOURS_BACK) {
                logger.warn(`Prediction ${prediction.id} is too old to check`);
                return;
            }
            const candles = await this.publicCrypto.getCandlestickData(
                prediction.symbol,
                '1h',
                hoursBack <= 50 ? 50 : 1000
            );
            const candle = candles.find((c: any[]) => Number(c[0]) === target);
            if (!candle) throw new Error('The candle to check against is not available yet');

            const actualPrice = parseFloat(candle[4]); // close price
            const change = (actualPrice - prediction.currentPrice) / prediction.currentPrice;
            const actualChange = change * 100;

            // The same limits as the model's own classes, so FLAT can be a correct answer.
            const actualDirection = change > UP_THRESHOLD ? 'UP' : change < DOWN_THRESHOLD ? 'DOWN' : 'NEUTRAL';

            // Update prediction with actual results
            await db.verifyPrediction(prediction.id, {
                actualDirection,
                actualChange,
                actualPrice
            });

            logger.info(`✅ Verified ${prediction.symbol}: Predicted ${prediction.predictedDirection}, Actual ${actualDirection}`);
        } catch (error) {
            logger.error({ err: error }, `Failed to verify prediction for ${prediction.symbol}:`);
            throw error;
        }
    }

}

// Export singleton instance
export const predictionVerifier = new PredictionVerificationService();
