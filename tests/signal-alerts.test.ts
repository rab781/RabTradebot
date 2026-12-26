import { formatSignalAlert, MAX_SUBSCRIPTIONS, SignalAlertService, signalOnLastCandle } from '../src/services/signalAlerts';

const H4 = 4 * 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

/** Enters on close 2, exits on close 1. */
const strategy: any = {
    name: 'Fake', timeframe: '4h', startupCandleCount: 2,
    populateIndicators: (f: any) => f,
    populateEntryTrend: (f: any) => ({ ...f, enter_long: f.close.map((c: number) => (c === 2 ? 1 : 0)) }),
    populateExitTrend: (f: any) => ({ ...f, exit_long: f.close.map((c: number) => (c === 1 ? 1 : 0)) }),
};
const candles = (closes: number[]) => closes.map((close, i) => ({
    timestamp: T0 + i * H4, date: new Date(T0 + i * H4), open: close, high: close, low: close, close, volume: 1,
}));

describe('signalOnLastCandle', () => {
    const action = (...closes: number[]) => signalOnLastCandle(strategy, 'BTCUSDT', candles([0, 0, ...closes])).action;

    it('reports a BUY once per trade and a SELL only after a BUY', () => {
        expect(action(2)).toBe('BUY');
        expect(action(2, 2)).toBeNull();
        expect(action(2, 0, 1)).toBe('SELL');
        expect(action(2, 1, 1)).toBeNull();
        expect(action(1)).toBeNull();
        expect(action(2, 1, 2)).toBe('BUY');
    });
});

describe('SignalAlertService', () => {
    let closes: number[];
    let now: number;
    let saved: Map<number, string>;
    let send: jest.Mock;
    let fetchCandles: jest.Mock;
    const make = () => new SignalAlertService({
        strategy, send, fetchCandles, now: () => now,
        store: {
            setUserPreference: async (id, _key, value) => saved.set(id, value),
            getUsersByPreferenceKey: async () => [...saved].map(([userId, value]) => ({ userId, value })),
        },
    });
    /** Adds a finished candle and moves the clock one minute past its close. */
    const close = (value: number) => {
        closes.push(value);
        now = T0 + closes.length * H4 + 60_000;
    };

    beforeEach(() => {
        closes = [0, 0, 0];
        now = T0 + 3 * H4 + 60_000;
        saved = new Map();
        send = jest.fn().mockResolvedValue(true);
        fetchCandles = jest.fn(async () => candles(closes));
    });

    it('alerts once on the next closed candle, and fetches once for two users', async () => {
        const svc = make();
        const { nextCheckAt } = await svc.subscribe(1, 'BTCUSDT');
        await svc.subscribe(2, 'BTCUSDT');
        expect(nextCheckAt.getTime()).toBe(T0 + 4 * H4);
        fetchCandles.mockClear();

        await svc.check();
        expect(fetchCandles).not.toHaveBeenCalled();
        close(2);
        await svc.check();
        await svc.check();
        expect(fetchCandles).toHaveBeenCalledTimes(1);
        expect(send.mock.calls.map(([id]) => id)).toEqual([1, 2]);
        expect(send.mock.calls[0][1]).toContain('SINYAL BUY — BTCUSDT');
        expect(send.mock.calls[0][1]).toContain('2026-01-01 16:00 UTC');
    });

    it('waits for a late candle, a failed fetch and an unreachable Telegram instead of losing the signal', async () => {
        const svc = make();
        await svc.subscribe(1, 'BTCUSDT');
        close(2);
        fetchCandles.mockResolvedValueOnce(candles([0, 0, 0]));
        await svc.check();
        fetchCandles.mockRejectedValueOnce(new Error('offline'));
        await svc.check();
        send.mockRejectedValueOnce(new Error('network'));
        await svc.check();
        send.mockResolvedValueOnce(false);
        await svc.check();
        expect(send).toHaveBeenCalledTimes(2);
        await svc.check();
        await svc.check();
        expect(send).toHaveBeenCalledTimes(3);
    });

    it('does not judge a candle in the seconds around its close', async () => {
        const svc = make();
        await svc.subscribe(1, 'BTCUSDT');
        close(2);
        now -= 50_000;
        await svc.check();
        expect(send).not.toHaveBeenCalled();
    });

    it('survives a restart and stops after unsubscribe', async () => {
        await make().subscribe(1, 'BTCUSDT');
        saved.set(9, 'broken');
        const svc = make();
        await svc.start();
        svc.stop();
        expect(svc.list(1)).toEqual(['BTCUSDT']);
        close(2);
        await svc.check();
        expect(send).toHaveBeenCalledTimes(1);

        expect(await svc.unsubscribe(1, 'BTCUSDT')).toBe(true);
        expect(await svc.unsubscribe(1, 'BTCUSDT')).toBe(false);
        close(1);
        await svc.check();
        expect(send).toHaveBeenCalledTimes(1);
        expect(saved.get(1)).toBe('{}');
    });

    it('refuses an unknown symbol and too many symbols', async () => {
        const svc = make();
        fetchCandles.mockRejectedValueOnce(new Error('Invalid symbol'));
        await expect(svc.subscribe(1, 'NOPEUSDT')).rejects.toThrow('Invalid symbol');
        expect(svc.list(1)).toEqual([]);
        for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) await svc.subscribe(1, `C${i}USDT`);
        await expect(svc.subscribe(1, 'MOREUSDT')).rejects.toThrow('Maksimal');
        await expect(svc.subscribe(1, 'C0USDT')).resolves.toBeDefined();
    });
});

it('says that no order is placed', () => {
    expect(formatSignalAlert('BTCUSDT', strategy, { action: 'SELL', price: 5, candleTime: T0 })).toContain('tidak ada order');
});
