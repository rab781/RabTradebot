import {
    parseTradeQuery,
    tradeWhere,
    toTradeView,
    computePerformance,
    unrealizedPnl,
    summarizeUsdt,
} from '../src/api/apiRouter';

describe('F8-3 trade query parsing', () => {
    test('defaults: no filter, limit 50, offset 0', () => {
        expect(parseTradeQuery({})).toEqual({ status: undefined, symbol: undefined, limit: 50, offset: 0 });
    });

    test('status is case-insensitive and maps to OPEN or CLOSED', () => {
        expect(parseTradeQuery({ status: 'open' })).toMatchObject({ status: 'OPEN' });
        expect(parseTradeQuery({ status: 'Closed' })).toMatchObject({ status: 'CLOSED' });
    });

    test('rejects unknown status values', () => {
        expect(parseTradeQuery({ status: 'pending' })).toEqual({ error: 'status must be open or closed' });
    });

    test('limit is clamped to 1..200 and offset is never negative', () => {
        expect(parseTradeQuery({ limit: '5000', offset: '-3' })).toMatchObject({ limit: 200, offset: 0 });
        expect(parseTradeQuery({ limit: '0' })).toMatchObject({ limit: 1 });
        expect(parseTradeQuery({ limit: 'abc' })).toMatchObject({ limit: 50 });
    });

    test('date range and result become a filter on closed trades', () => {
        const q = parseTradeQuery({ status: 'closed', symbol: 'btcusdt', from: '2026-12-01', to: '2026-12-08T17:00:00.000Z', result: 'WIN' });
        if ('error' in q) throw new Error(q.error);
        expect(tradeWhere(q)).toEqual({
            status: 'CLOSED',
            symbol: 'BTCUSDT',
            exitTime: { gte: new Date('2026-12-01T00:00:00Z'), lt: new Date('2026-12-08T17:00:00Z') },
            profit: { gt: 0 },
        });
        const loss = parseTradeQuery({ result: 'loss' });
        if ('error' in loss) throw new Error(loss.error);
        expect(tradeWhere(loss)).toEqual({ status: 'CLOSED', profit: { lt: 0 } });
        expect(tradeWhere({ limit: 50, offset: 0 })).toEqual({});
    });

    test('rejects bad dates, reversed ranges and unknown results', () => {
        expect(parseTradeQuery({ from: 'yesterday' })).toHaveProperty('error');
        expect(parseTradeQuery({ to: '2026-13-45' })).toHaveProperty('error');
        expect(parseTradeQuery({ from: '2026-12-08', to: '2026-12-01' })).toHaveProperty('error');
        expect(parseTradeQuery({ result: 'even' })).toHaveProperty('error');
        expect(parseTradeQuery({ status: 'open', result: 'win' })).toHaveProperty('error');
    });

    test('symbol is upper-cased', () => {
        expect(parseTradeQuery({ symbol: 'xrpusdt' })).toMatchObject({ symbol: 'XRPUSDT' });
    });
});

describe('F8-3 trade view', () => {
    test('duration is exit minus entry for closed trades', () => {
        const view = toTradeView(
            {
                id: 't1', symbol: 'XRPUSDT', side: 'LONG', entryPrice: 1, exitPrice: 1.1, quantity: 10,
                leverage: 1, profit: 1, status: 'CLOSED',
                entryTime: new Date('2026-12-01T00:00:00Z'), exitTime: new Date('2026-12-01T02:00:00Z'),
            },
            Date.UTC(2026, 11, 5)
        );
        expect(view).toEqual({
            id: 't1', symbol: 'XRPUSDT', side: 'LONG', entryPrice: 1, exitPrice: 1.1, quantity: 10, profit: 1,
            profitPct: null, strategyName: null, status: 'CLOSED',
            entryTime: '2026-12-01T00:00:00.000Z', exitTime: '2026-12-01T02:00:00.000Z',
            duration: 2 * 60 * 60 * 1000,
        });
    });

    test('open trades measure duration up to now', () => {
        const now = Date.UTC(2026, 11, 1, 1);
        const view = toTradeView({
            id: 't2', symbol: 'BTCUSDT', side: 'SHORT', entryPrice: 1, exitPrice: null, quantity: 1,
            leverage: 1, profit: null, status: 'OPEN', entryTime: new Date(Date.UTC(2026, 11, 1)), exitTime: null,
        }, now);
        expect(view.duration).toBe(60 * 60 * 1000);
    });
});

describe('F8-4 performance', () => {
    test('empty history gives zeros and nulls, not NaN', () => {
        const p = computePerformance([]);
        expect(p).toEqual({
            closedTrades: 0, equityCurve: [], sharpeRatio: null, sortinoRatio: null, calmarRatio: null, monthlyReturns: [], maxDrawdown: 0, maxDrawdownPct: null,
            totalReturn: 0, winRate: null, profitFactor: null,
        });
    });

    test('equity curve, drawdown, win rate and profit factor from closed trades', () => {
        const p = computePerformance([
            { profit: 10, profitPct: 1, exitTime: new Date('2026-12-01T00:00:00Z') },
            { profit: -4, profitPct: -0.4, exitTime: new Date('2026-12-02T00:00:00Z') },
            { profit: 6, profitPct: 0.6, exitTime: new Date('2026-12-03T00:00:00Z') },
            { profit: -8, profitPct: -0.8, exitTime: new Date('2026-12-04T00:00:00Z') },
        ]);
        expect(p.closedTrades).toBe(4);
        expect(p.equityCurve.map((e) => e.equity)).toEqual([10, 6, 12, 4]);
        expect(p.totalReturn).toBe(4);
        // peak 12 falls to 4: drawdown 8, which is 66.67% of the peak
        expect(p.maxDrawdown).toBe(8);
        expect(p.maxDrawdownPct).toBeCloseTo(66.67, 1);
        expect(p.winRate).toBe(0.5);
        // gross profit 16, gross loss 12
        expect(p.profitFactor).toBeCloseTo(16 / 12, 6);
    });

    test('sortino uses downside deviation over all trades', () => {
        const p = computePerformance([
            { profit: 20, profitPct: 20, exitTime: new Date('2026-12-01T00:00:00Z') },
            { profit: -10, profitPct: -10, exitTime: new Date('2026-12-02T00:00:00Z') },
        ]);
        // mean 0.05, downside sqrt(0.1^2 / 2) = 0.070711
        expect(p.sortinoRatio).toBeCloseTo(0.707107, 5);
        // two days of history is too short to annualise
        expect(p.calmarRatio).toBeNull();
    });

    test('calmar annualises profit from the first entry and divides by the drawdown', () => {
        const p = computePerformance([
            { profit: 30, profitPct: 3, entryTime: new Date('2026-01-01T00:00:00Z'), exitTime: new Date('2026-02-01T00:00:00Z') },
            { profit: -10, profitPct: -1, entryTime: new Date('2026-03-01T00:00:00Z'), exitTime: new Date('2026-03-15T00:00:00Z') },
        ]);
        // 20 over 73 days is 100 a year, drawdown 10
        expect(p.calmarRatio).toBeCloseTo(10, 6);
    });

    test('monthly returns group by UTC exit month, oldest first', () => {
        const p = computePerformance([
            { profit: 5, profitPct: 1, exitTime: new Date('2027-01-01T00:00:00Z') },
            { profit: 4, profitPct: 1, exitTime: new Date('2026-12-31T23:59:59Z') },
            { profit: -1, profitPct: -1, exitTime: new Date('2026-12-02T00:00:00Z') },
        ]);
        expect(p.monthlyReturns).toEqual([
            { month: '2026-12', profit: 3, trades: 2 },
            { month: '2027-01', profit: 5, trades: 1 },
        ]);
    });

    test('profit factor is null when there is no losing trade', () => {
        const p = computePerformance([{ profit: 5, profitPct: 0.5, exitTime: new Date('2026-12-01T00:00:00Z') }]);
        expect(p.profitFactor).toBeNull();
    });

    test('per-trade sharpe is null when returns do not vary', () => {
        const p = computePerformance([
            { profit: 1, profitPct: 1, exitTime: new Date('2026-12-01T00:00:00Z') },
            { profit: 1, profitPct: 1, exitTime: new Date('2026-12-02T00:00:00Z') },
        ]);
        expect(p.sharpeRatio).toBeNull();
    });

    test('trades without an exit time or profit are ignored', () => {
        const p = computePerformance([
            { profit: null, profitPct: null, exitTime: null },
            { profit: 3, profitPct: 0.3, exitTime: new Date('2026-12-01T00:00:00Z') },
        ]);
        expect(p.closedTrades).toBe(1);
    });
});

describe('F8-2 portfolio helpers', () => {
    test('unrealised PnL is positive when a long price rises and a short price falls', () => {
        expect(unrealizedPnl('LONG', 1, 10, 1.2)).toBeCloseTo(2, 10);
        expect(unrealizedPnl('SHORT', 1, 10, 0.8)).toBeCloseTo(2, 10);
    });

    test('unrealised PnL is null when the current price is unknown', () => {
        expect(unrealizedPnl('LONG', 1, 10, null)).toBeNull();
    });

    test('USDT totals include locked funds, and other assets are ignored', () => {
        expect(
            summarizeUsdt([
                { asset: 'BTC', free: '1', locked: '0' },
                { asset: 'USDT', free: '100', locked: '25' },
            ])
        ).toEqual({ totalBalance: 125, availableBalance: 100 });
    });

    test('no USDT balance gives zeros', () => {
        expect(summarizeUsdt([])).toEqual({ totalBalance: 0, availableBalance: 0 });
    });
});
