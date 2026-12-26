import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ADX, EMA, MACD, RSI, SMA } from 'technicalindicators';
import { buildTrainingSet, gruDir, scoreMatrix } from '../src/ml/gruTraining';
import { SimpleGRUModel } from '../src/ml/simpleGRUModel';
import { db } from '../src/services/databaseService';
import { FeatureEngineeringService } from '../src/services/featureEngineering';
import { HealthMonitor } from '../src/services/healthMonitor';
import { MlPredictor } from '../src/services/mlPredictor';
import { formatModelTest, formatStats, toPredictionStats } from '../src/services/mlReport';
import { PredictionVerificationService } from '../src/services/predictionVerifier';
import { OHLCVCandle } from '../src/types/dataframe';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);

function makeCandles(count: number, start = START): OHLCVCandle[] {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        const open = price;
        price *= 1 + (random() - 0.5) * 0.02;
        const timestamp = start + i * HOUR;
        return {
            timestamp, open, close: price, volume: 100 + random() * 50, date: new Date(timestamp),
            high: Math.max(open, price) * 1.002, low: Math.min(open, price) * 0.998,
        };
    });
}
const toRaw = (candles: OHLCVCandle[]) =>
    candles.map((c) => [c.timestamp, `${c.open}`, `${c.high}`, `${c.low}`, `${c.close}`, `${c.volume}`]);

describe('features', () => {
    it('gives each candle the indicators of that same candle', () => {
        const candles = makeCandles(420);
        const features = new FeatureEngineeringService(false).extractFeatures(candles, 'BTCUSDT');
        const check = (count: number) => {
            const closes = candles.slice(0, count).map((c) => c.close);
            const high = candles.slice(0, count).map((c) => c.high);
            const low = candles.slice(0, count).map((c) => c.low);
            const last = <T>(values: T[]) => values[values.length - 1];
            const feature = features.find((f) => f.timestamp === candles[count - 1].timestamp)!;
            expect(feature.rsi_14).toBe(last(RSI.calculate({ period: 14, values: closes })));
            expect(feature.ema_21).toBeCloseTo(last(EMA.calculate({ period: 21, values: closes })), 6);
            expect(feature.sma_200).toBeCloseTo(last(SMA.calculate({ period: 200, values: closes })), 6);
            expect(feature.adx).toBeCloseTo(last(ADX.calculate({ period: 14, close: closes, high, low })).adx, 6);
            expect(feature.macd).toBeCloseTo(last(MACD.calculate({
                values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9,
                SimpleMAOscillator: false, SimpleMASignal: false,
            })).MACD!, 6);
        };
        check(201); // the first candle that gets features
        check(300);
        check(420);
    });
});

describe('training data and score', () => {
    it('pairs each candle with the change of the next one and leaves out the last', () => {
        const candles = makeCandles(260);
        const { features, targets } = buildTrainingSet(candles, 'BTCUSDT');
        expect(features).toHaveLength(59);
        expect(features[0].timestamp).toBe(candles[200].timestamp);
        expect(targets[0]).toBeCloseTo(candles[201].close / candles[200].close - 1, 12);
        expect(targets[58]).toBeCloseTo(candles[259].close / candles[258].close - 1, 12);
    });

    it('compares the score with always giving the most common answer', () => {
        expect(scoreMatrix([[2, 0, 0], [1, 1, 0], [3, 1, 2]])).toEqual({ samples: 10, accuracy: 0.5, baseline: 0.6 });
        expect(scoreMatrix([[0, 0, 0], [0, 0, 0], [0, 0, 0]]).accuracy).toBe(0);
    });

    it('rejects a symbol that could leave the models folder', () => {
        expect(() => gruDir('../../etc')).toThrow('Invalid symbol');
    });
});

describe('saved model and hourly forecast', () => {
    let root: string;
    const now = START + 300 * HOUR + 5 * 60_000;
    const candles = makeCandles(300);

    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'gru-'));
        const { features, targets } = buildTrainingSet(candles.slice(0, 245), 'BTCUSDT');
        const model = new SimpleGRUModel();
        await model.quickTrain(features, targets, 1);
        await model.saveModel(gruDir('BTCUSDT', root), { symbol: 'BTCUSDT', trainedAt: 'v1' });
        const all = buildTrainingSet(candles, 'BTCUSDT').features;
        const before = await model.predict(all);
        const loaded = new SimpleGRUModel();
        const meta = await loaded.loadModel(gruDir('BTCUSDT', root));
        expect(meta.trainedAt).toBe('v1');
        expect((await loaded.predict(all)).probabilities).toEqual(before.probabilities);
    }, 60_000);
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    function setup(rows = candles) {
        const saved: any[] = [];
        const predictor = new MlPredictor({
            root,
            now: () => now,
            getCandles: async () => toRaw(rows),
            hasPredictionSince: async (_model, symbol, since) => {
                expect(since.getTime()).toBe(START + 300 * HOUR);
                return saved.some((p) => p.symbol === symbol);
            },
            savePrediction: async (p) => { saved.push(p); },
        });
        return { predictor, saved };
    }

    it('records one forecast per hour, from the close of the last finished candle', async () => {
        const { predictor, saved } = setup();
        expect(await predictor.recordDue(1)).toBe(1);
        expect(await predictor.recordDue(1)).toBe(0);
        const again = (await predictor.forecast('BTCUSDT'))!;
        expect(await Promise.all([predictor.record(again, 1), predictor.record(again, 1)])).toEqual([false, false]);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ modelVersion: 'v1', currentPrice: candles[299].close });
        expect(['UP', 'DOWN', 'NEUTRAL']).toContain(saved[0].predictedDirection);
    });

    it('does not forecast without a model or from an old candle', async () => {
        expect(await setup().predictor.forecast('ETHUSDT')).toBeNull();
        const stale = setup(candles.slice(0, 299));
        await expect(stale.predictor.forecast('BTCUSDT')).rejects.toThrow('not available yet');
        expect(await stale.predictor.recordDue(1)).toBe(0);
    });
});

describe('checking a prediction', () => {
    afterEach(() => jest.restoreAllMocks());

    it.each([
        [100.2, 'NEUTRAL'],
        [100.4, 'UP'],
        [99.6, 'DOWN'],
    ])('judges the hour it was about: close %p is %s', async (close, expected) => {
        const hour = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;
        const verify = jest.spyOn(db, 'verifyPrediction').mockResolvedValue({} as any);
        jest.spyOn(db, 'getUnverifiedPredictions').mockResolvedValue([
            { id: 'a', symbol: 'BTCUSDT', predictedDirection: 'UP', currentPrice: 100, predictionTime: new Date(hour + 90_000) },
        ] as any);
        const service = new PredictionVerificationService();
        (service as any).publicCrypto = {
            // Later candles moved a lot; they must not matter.
            getCandlestickData: async () => [[hour - HOUR, '', '', '', '50'], [hour, '', '', '', `${close}`], [hour + HOUR, '', '', '', '200']],
        };
        await service.verifyPredictions();
        expect(verify).toHaveBeenCalledWith('a', expect.objectContaining({ actualDirection: expected, actualPrice: close }));
    });
});

describe('what the user sees', () => {
    it('says there is no data instead of 0%', () => {
        const none = toPredictionStats([]);
        expect(none.accuracy).toBeNull();
        expect(formatStats(none)).toBe('No checked predictions yet');
        const row = (wasCorrect: boolean, actualDirection: string) => ({ wasCorrect, actualDirection, confidence: 0.4 });
        const some = toPredictionStats([row(true, 'UP'), row(false, 'NEUTRAL'), row(false, 'NEUTRAL'), row(true, 'NEUTRAL')]);
        expect(some).toMatchObject({ total: 4, correct: 2, accuracy: 50, baseline: 75 });
    });

    it('warns when the model is no better than a simple guess', () => {
        const meta = { testAccuracy: 0.5, baselineAccuracy: 0.6, testSamples: 100 } as any;
        expect(formatModelTest(meta)).toContain('did not beat');
        expect(formatModelTest({ ...meta, testAccuracy: 0.7 })).not.toContain('did not beat');
    });

    it('does not alert without data, and alerts once when accuracy is low', async () => {
        let accuracy: number | null = null;
        const alert = jest.fn().mockResolvedValue(undefined);
        const monitor = new HealthMonitor();
        monitor.setAlertCallback(alert);
        monitor.setServices({ mlModel: { getRecentAccuracy: () => accuracy } });
        await monitor.checkModelAccuracy();
        expect(monitor.getComponentStatus('modelAccuracy')?.status).toBe('ok');
        expect(alert).not.toHaveBeenCalled();
        accuracy = 0.2;
        await monitor.checkModelAccuracy();
        await monitor.checkModelAccuracy();
        expect(alert).toHaveBeenCalledTimes(1);
    });

    it('keeps the ML commands out of the Telegram menus and help', () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/enhancedBot.ts'), 'utf8');
        expect(source).not.toMatch(/Markup\.button\.callback\([^)]*'run:ml/);
        expect(source).not.toMatch(/^\/(mlpredict|trainmodel|mlstatus|mlstats)\b[^$\n]* - /m);
        expect(source).toContain("bot.command('mlstatus'");
    });
});
