/** Hourly candles for research, kept on disk so an experiment downloads them only once. */
import * as fs from 'fs';
import * as path from 'path';
import { DataManager } from '../services/dataManager';

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const CACHE_DIR = path.join('data', 'cache', 'klines');

/** [open time, open, high, low, close] */
export type Candle = [number, number, number, number, number];

/** Closed 1h candles from `from` up to, not including, `to`. */
export async function hourlyHistory(symbol: string, from: number, to: number): Promise<Candle[]> {
    if (to > Date.now()) throw new Error('The end must be in the past, or the last candle is not closed');
    const file = path.join(CACHE_DIR, `${symbol}-1h-${from}-${to}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as Candle[];
    const history = await new DataManager().downloadHistoricalData({
        symbol,
        timeframe: '1h',
        startDate: new Date(from),
        endDate: new Date(to - 1),
    });
    const candles = history
        .filter((c) => c.timestamp + HOUR_MS <= to)
        .map((c): Candle => [c.timestamp, c.open, c.high, c.low, c.close]);
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(candles));
    fs.renameSync(`${file}.tmp`, file);
    return candles;
}

export interface DailyBar {
    /** Days since 1970 (UTC). */
    day: number;
    close: number;
    /** Sum of squared hourly log returns. */
    realizedVariance: number;
}

/** UTC days; a day with fewer than 20 hours of trading is left out. */
export function toDaily(candles: Candle[]): DailyBar[] {
    const byDay = new Map<number, Candle[]>();
    for (const candle of candles) {
        const day = Math.floor(candle[0] / DAY_MS);
        const list = byDay.get(day);
        if (list) list.push(candle);
        else byDay.set(day, [candle]);
    }
    const out: DailyBar[] = [];
    for (const [day, hours] of byDay) {
        if (hours.length < 20) continue;
        let previous = hours[0][1];
        let realizedVariance = 0;
        for (const hour of hours) {
            realizedVariance += Math.log(hour[4] / previous) ** 2;
            previous = hour[4];
        }
        out.push({ day, close: previous, realizedVariance });
    }
    return out;
}
