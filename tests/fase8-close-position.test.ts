import { closePosition, formatCloseRequest, formatCloseResult, parseCloseStart } from '../src/services/closePosition';
import { LiveEntrySignalService } from '../src/services/liveEntrySignal';

const trade = { id: 't1', userId: 1, symbol: 'BTCUSDT', quantity: 0.01, entryPrice: 50_000, status: 'LIVE_OPEN' };

function deps(statusAfter = 'CLOSED', exitReason = 'manual_close') {
    return {
        getOpenLiveTrades: jest.fn(async (userId: number) => (userId === 1 ? [trade] : [])),
        getTradeById: jest.fn(async () => ({ status: statusAfter })),
        executeExit: jest.fn(async () => ({ exitPrice: 51_000, reason: exitReason })),
    };
}

describe('closePosition', () => {
    it('sells the named trade and reports the price', async () => {
        const d = deps();
        await expect(closePosition(d, 1, 't1')).resolves.toEqual({
            status: 'closed', symbol: 'BTCUSDT', exitPrice: 51_000, byExchangeStop: false,
        });
        expect(d.executeExit).toHaveBeenCalledTimes(1);
        expect(d.executeExit).toHaveBeenCalledWith('t1', 'manual_close');
    });

    it('sends no order for an old button or another user', async () => {
        const d = deps();
        await expect(closePosition(d, 1, 'closed-before')).resolves.toEqual({ status: 'not_open' });
        await expect(closePosition(d, 2, 't1')).resolves.toEqual({ status: 'not_open' });
        expect(d.executeExit).not.toHaveBeenCalled();
    });

    it('does not call an unconfirmed sell closed', async () => {
        const result = await closePosition(deps('LIVE_EXIT_PENDING_RECONCILIATION'), 1, 't1');
        expect(result).toEqual({ status: 'pending', symbol: 'BTCUSDT' });
        expect(formatCloseResult(result, true)).not.toContain('✅');
    });

    it('passes an exchange error on', async () => {
        const d = deps();
        d.executeExit.mockRejectedValue(new Error('No free BTC'));
        await expect(closePosition(d, 1, 't1')).rejects.toThrow('No free BTC');
    });
});

describe('close messages', () => {
    it('reads the symbol from the dashboard link only', () => {
        expect(parseCloseStart('/start close_BTCUSDT')).toBe('BTCUSDT');
        expect(parseCloseStart('/start@my_bot close_ethusdt')).toBe('ETHUSDT');
        expect(parseCloseStart('/start')).toBeNull();
        expect(parseCloseStart('/start close_BTC/USDT')).toBeNull();
    });

    it('shows the estimated result, or says the price is unavailable', () => {
        expect(formatCloseRequest(trade, 49_000)).toContain('-10.00 USDT (-2.00%)');
        expect(formatCloseRequest(trade, null)).toContain('tidak tersedia');
    });

    it('warns that a running session can enter again', () => {
        const closed = { status: 'closed' as const, symbol: 'BTCUSDT', exitPrice: 1, byExchangeStop: false };
        expect(formatCloseResult(closed, true)).toContain('/livetrade stop');
        expect(formatCloseResult(closed, false)).not.toContain('/livetrade stop');
    });
});

describe('skipCurrentCandle', () => {
    const H4 = 14_400_000;
    const start = Math.floor(Date.UTC(2026, 11, 26) / H4) * H4;
    const strategy = {
        name: 'S', timeframe: '4h', startupCandleCount: 1,
        populateIndicators: (f: any) => f,
        populateEntryTrend: (f: any) => ({ ...f, enter_long: f.close.map(() => 1) }),
    } as any;

    it('blocks the candle of the manual close, not the next one', async () => {
        let now = start + 60_000;
        const fetchClosedCandles = async () => {
            const last = Math.floor(now / H4) * H4 - H4;
            return [2, 1, 0].map((i) => ({
                timestamp: last - i * H4, open: 1, high: 1, low: 1, close: 1, volume: 1, date: new Date(last - i * H4),
            }));
        };
        const service = new LiveEntrySignalService({ fetchClosedCandles, now: () => now });
        expect((await service.evaluate(strategy, 'BTCUSDT')).action).toBe('BUY');
        service.skipCurrentCandle(strategy, 'BTCUSDT');
        expect((await service.evaluate(strategy, 'BTCUSDT')).action).toBe('HOLD');
        now += H4;
        expect((await service.evaluate(strategy, 'BTCUSDT')).action).toBe('BUY');
    });
});
