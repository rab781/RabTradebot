import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createApiRouter } from '../src/api/apiRouter';
import { PublicCryptoService } from '../src/services/publicCryptoService';
import { activeSymbols, alertLimitError, checkAlerts, MAX_ALERT_SYMBOLS, parseAlerts, PriceAlert } from '../src/web/src/alertRules';
import { sparklinePath } from '../src/web/src/format';

const NOW = '2026-12-22T00:00:00.000Z';

function alert(id: string, over: Partial<PriceAlert> = {}): PriceAlert {
    return { id, symbol: 'BTCUSDT', direction: 'above', price: 100, createdAt: NOW, triggeredAt: null, triggeredPrice: null, ...over };
}

describe('F8-18 price alert rules', () => {
    it('fires at the price or beyond, on the right side and symbol, once', () => {
        const alerts = [alert('up'), alert('down', { direction: 'below', price: 90 }), alert('other', { symbol: 'ETHUSDT' })];
        expect(checkAlerts(alerts, 'BTCUSDT', 99.9, NOW).fired).toEqual([]);

        const first = checkAlerts(alerts, 'BTCUSDT', 100, NOW);
        expect(first.fired.map((a) => a.id)).toEqual(['up']);
        expect(first.alerts[0]).toMatchObject({ triggeredAt: NOW, triggeredPrice: 100 });
        expect(checkAlerts(first.alerts, 'BTCUSDT', 101, NOW).fired).toEqual([]);

        expect(checkAlerts(first.alerts, 'BTCUSDT', 89, NOW).fired.map((a) => a.id)).toEqual(['down']);
    });

    it('drops damaged stored entries', () => {
        expect(parseAlerts(null)).toEqual([]);
        expect(parseAlerts('{not json')).toEqual([]);
        expect(parseAlerts('{"a":1}')).toEqual([]);
        const raw = JSON.stringify([alert('ok'), null, alert('bad', { price: -1 }), { id: 'x' }]);
        expect(parseAlerts(raw).map((a) => a.id)).toEqual(['ok']);
    });

    it('limits the watched symbols, not counting alerts that already fired', () => {
        const full = Array.from({ length: MAX_ALERT_SYMBOLS }, (_, i) => alert(String(i), { symbol: `COIN${i}USDT` }));
        expect(alertLimitError(full, 'NEWUSDT')).not.toBeNull();
        expect(alertLimitError(full, 'COIN0USDT')).toBeNull();
        full[0] = { ...full[0], triggeredAt: NOW };
        expect(activeSymbols(full)).toHaveLength(MAX_ALERT_SYMBOLS - 1);
        expect(alertLimitError(full, 'NEWUSDT')).toBeNull();
    });
});

describe('F8-17 price line', () => {
    it('keeps the entry price inside the chart', () => {
        expect(sparklinePath([10, 20], 30, 100, 40, 0)).toEqual({ points: '0.0,40.0 100.0,20.0', entryY: 0 });
        expect(sparklinePath([5, 5], 5, 100, 40, 0)).toEqual({ points: '0.0,20.0 100.0,20.0', entryY: 20 });
        expect(sparklinePath([5], 5, 100, 40)).toBeNull();
    });
});

describe('GET /api/market/candles', () => {
    let server: Server;
    let base: string;
    const spy = jest.spyOn(PublicCryptoService.prototype, 'getCandlestickData');

    beforeAll(async () => {
        const app = express();
        app.use('/api', createApiRouter());
        server = app.listen(0);
        await new Promise((r) => server.once('listening', r));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/market/candles`;
    });
    afterAll(async () => {
        spy.mockRestore();
        await new Promise((r) => server.close(r));
    });

    it('returns closing prices', async () => {
        spy.mockResolvedValueOnce([[1000, '1', '2', '0.5', '1.5', '10']]);
        const res = await fetch(`${base}?symbol=btcusdt&limit=9999`);
        expect(await res.json()).toEqual([{ time: 1000, close: 1.5 }]);
        expect(spy).toHaveBeenCalledWith('BTCUSDT', '1h', 200);
    });

    it('answers 400 for bad input and 404 for an unknown symbol', async () => {
        expect((await fetch(`${base}?symbol=BTC/USDT`)).status).toBe(400);
        expect((await fetch(`${base}?symbol=BTCUSDT&interval=7m`)).status).toBe(400);
        spy.mockRejectedValueOnce(new Error('Invalid symbol: NOPEUSDT. Please check'));
        const res = await fetch(`${base}?symbol=NOPEUSDT`);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Binance does not list NOPEUSDT' });
    });
});
