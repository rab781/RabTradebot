import { fork } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { GRU_ROOT, GRU_TIMEFRAME, GRU_TIMEFRAME_MS, GruMeta, gruDir } from '../ml/gruTraining';
import { SimpleGRUModel, SimplePrediction } from '../ml/simpleGRUModel';
import { OHLCVCandle } from '../types/dataframe';
import { logger } from '../utils/logger';
import { FeatureEngineeringService } from './featureEngineering';

export const GRU_MODEL_NAME = 'GRU';
const CANDLES = 300;

export interface MlForecast {
    symbol: string;
    prediction: SimplePrediction;
    /** Close of the newest finished candle: the price the forecast starts from. */
    price: number;
    meta: GruMeta;
}

export interface MlPredictorDeps {
    getCandles(symbol: string, interval: string, limit: number): Promise<any[][]>;
    hasPredictionSince(modelName: string, symbol: string, since: Date): Promise<boolean>;
    savePrediction(prediction: {
        userId: number;
        symbol: string;
        modelName: string;
        modelVersion: string;
        predictedDirection: string;
        confidence: number;
        predictedChange: number;
        currentPrice: number;
    }): Promise<unknown>;
    root?: string;
    now?: () => number;
}

/** Forecasts the next 1h candle with the model trained for that symbol, and records each hour once. */
export class MlPredictor {
    private readonly loaded = new Map<string, { savedAt: number; model: SimpleGRUModel; meta: GruMeta }>();
    private queue: Promise<unknown> = Promise.resolve();
    private readonly root: string;
    private readonly now: () => number;

    constructor(private readonly deps: MlPredictorDeps) {
        this.root = deps.root ?? GRU_ROOT;
        this.now = deps.now ?? Date.now;
    }

    trainedSymbols(): string[] {
        if (!fs.existsSync(this.root)) return [];
        return fs.readdirSync(this.root).filter(
            (name) => /^[A-Z0-9]+$/.test(name) && fs.existsSync(path.join(this.root, name, 'model.json')),
        );
    }

    /** Facts about the trained model, or null when this symbol has none. */
    async meta(symbol: string): Promise<GruMeta | null> {
        return (await this.load(symbol))?.meta ?? null;
    }

    /** Null when no model has been trained for this symbol. */
    async forecast(symbol: string): Promise<MlForecast | null> {
        const current = await this.load(symbol);
        if (!current) return null;
        const raw = await this.deps.getCandles(symbol, GRU_TIMEFRAME, CANDLES);
        const candles: OHLCVCandle[] = raw.map((c) => ({
            timestamp: c[0],
            open: parseFloat(c[1]),
            high: parseFloat(c[2]),
            low: parseFloat(c[3]),
            close: parseFloat(c[4]),
            volume: parseFloat(c[5]),
            date: new Date(c[0]),
        }));
        const newest = candles[candles.length - 1];
        const hourStart = Math.floor(this.now() / GRU_TIMEFRAME_MS) * GRU_TIMEFRAME_MS;
        if (!newest || newest.timestamp !== hourStart - GRU_TIMEFRAME_MS) {
            throw new Error('The newest finished candle is not available yet. Try again in a minute.');
        }
        const features = new FeatureEngineeringService(false).extractFeatures(candles, symbol);
        return { symbol, prediction: await current.model.predict(features), price: newest.close, meta: current.meta };
    }

    /** Stores at most one forecast per symbol and hour, so repeating a command cannot weigh double. */
    record(forecast: MlForecast, userId: number): Promise<boolean> {
        const run = this.queue.then(async () => {
            const hourStart = new Date(Math.floor(this.now() / GRU_TIMEFRAME_MS) * GRU_TIMEFRAME_MS);
            if (await this.deps.hasPredictionSince(GRU_MODEL_NAME, forecast.symbol, hourStart)) return false;
            await this.deps.savePrediction({
                userId,
                symbol: forecast.symbol,
                modelName: GRU_MODEL_NAME,
                modelVersion: forecast.meta.trainedAt,
                predictedDirection: forecast.prediction.predictedClass,
                confidence: forecast.prediction.confidence,
                predictedChange: 0, // the model predicts a direction, not a size
                currentPrice: forecast.price,
            });
            return true;
        });
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** Records this hour's forecast for every trained symbol that has none yet. */
    async recordDue(userId: number): Promise<number> {
        let recorded = 0;
        for (const symbol of this.trainedSymbols()) {
            try {
                const hourStart = new Date(Math.floor(this.now() / GRU_TIMEFRAME_MS) * GRU_TIMEFRAME_MS);
                if (await this.deps.hasPredictionSince(GRU_MODEL_NAME, symbol, hourStart)) continue;
                const forecast = await this.forecast(symbol);
                if (forecast && (await this.record(forecast, userId))) recorded++;
            } catch (error) {
                logger.warn(`[ML] hourly forecast for ${symbol} skipped: ${(error as Error).message}`);
            }
        }
        return recorded;
    }

    private async load(symbol: string) {
        const dir = gruDir(symbol, this.root);
        const file = path.join(dir, 'model.json');
        if (!fs.existsSync(file)) return null;
        const savedAt = fs.statSync(file).mtimeMs;
        const known = this.loaded.get(symbol);
        if (known?.savedAt === savedAt) return known;
        const model = new SimpleGRUModel();
        const meta = (await model.loadModel(dir)) as unknown as GruMeta;
        const entry = { savedAt, model, meta };
        this.loaded.set(symbol, entry);
        return entry;
    }
}

let training: string | null = null;

/** Symbol being trained right now, or null. */
export const trainingSymbol = (): string | null => training;

/** Trains in a separate low-priority process and resolves when the new model is on disk. */
export function trainInBackground(
    symbol: string,
    days: number,
    timeoutMs = Math.max(60, days * 2) * 60_000,
): Promise<void> {
    if (training) return Promise.reject(new Error(`Training for ${training} is still running`));
    training = symbol;
    return new Promise<void>((resolve, reject) => {
        const typescript = __filename.endsWith('.ts');
        const child = fork(path.join(__dirname, '..', 'ml', `trainGruCli.${typescript ? 'ts' : 'js'}`),
            [symbol, String(days)], {
                silent: true,
                execArgv: typescript ? ['-r', 'ts-node/register/transpile-only'] : [],
            });
        let errors = '';
        child.stdout?.resume();
        child.stderr?.on('data', (chunk) => { errors = (errors + chunk).slice(-500); });
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.on('error', reject);
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(signal ? 'Training took too long or was stopped' : errors.trim() || `exit code ${code}`));
        });
        try {
            if (child.pid) require('os').setPriority(child.pid, 10);
        } catch { /* priority is only a courtesy */ }
    }).finally(() => { training = null; });
}
