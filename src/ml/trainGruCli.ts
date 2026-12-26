/**
 * Trains the GRU model in a process of its own: node dist/ml/trainGruCli.js BTCUSDT 60 [--walk-forward]
 * Training keeps one CPU core busy for minutes, which would hold up the bot's trading loop.
 */
import { DataManager } from '../services/dataManager';
import { GRU_TIMEFRAME, GRU_TIMEFRAME_MS, trainGru } from './gruTraining';

async function main(): Promise<void> {
    const symbol = (process.argv[2] ?? 'BTCUSDT').toUpperCase();
    const days = Number(process.argv[3] ?? 60);
    if (!Number.isInteger(days) || days < 30 || days > 1500) throw new Error('Days must be between 30 and 1500');

    const endDate = new Date();
    const history = await new DataManager().downloadHistoricalData({
        symbol,
        timeframe: GRU_TIMEFRAME,
        startDate: new Date(endDate.getTime() - days * 86_400_000),
        endDate,
    });
    const candles = history.filter((candle) => candle.timestamp + GRU_TIMEFRAME_MS <= endDate.getTime());
    const meta = await trainGru({ symbol, candles, walkForward: process.argv.includes('--walk-forward') });
    console.log(JSON.stringify(meta, null, 2));
}

// Started by the bot: stop together with it.
process.on('disconnect', () => process.exit(1));

main().then(
    () => process.exit(0),
    (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    },
);
