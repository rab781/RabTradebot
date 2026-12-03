import { parseClientMessage, toTickerMessage, MAX_SYMBOLS_PER_CLIENT } from '../src/api/marketSocket';

describe('F8-8 market socket messages', () => {
    test('auth needs a non-empty token', () => {
        expect(parseClientMessage('{"type":"auth","token":"abc"}')).toEqual({ type: 'auth', token: 'abc' });
        expect(parseClientMessage('{"type":"auth"}')).toEqual({ error: 'auth needs a token' });
    });

    test('subscribe upper-cases and de-duplicates symbols', () => {
        expect(parseClientMessage('{"type":"subscribe","symbols":["btcusdt","BTCUSDT","xrpusdt"]}')).toEqual({
            type: 'subscribe',
            symbols: ['BTCUSDT', 'XRPUSDT'],
        });
    });

    test('unsubscribe uses the same symbol rules', () => {
        expect(parseClientMessage('{"type":"unsubscribe","symbols":["ethusdt"]}')).toEqual({
            type: 'unsubscribe',
            symbols: ['ETHUSDT'],
        });
    });

    test('rejects symbols that are not plain alphanumeric pairs', () => {
        expect(parseClientMessage('{"type":"subscribe","symbols":["BTC/USDT"]}')).toEqual({
            error: 'invalid symbol: BTC/USDT',
        });
        expect(parseClientMessage('{"type":"subscribe","symbols":["A"]}')).toEqual({ error: 'invalid symbol: A' });
    });

    test('rejects an empty list or more than the per-client maximum', () => {
        expect(parseClientMessage('{"type":"subscribe","symbols":[]}')).toHaveProperty('error');
        const many = Array.from({ length: MAX_SYMBOLS_PER_CLIENT + 1 }, (_, i) => `COIN${i}`);
        expect(parseClientMessage(JSON.stringify({ type: 'subscribe', symbols: many }))).toHaveProperty('error');
    });

    test('rejects malformed JSON, non-objects and unknown types', () => {
        expect(parseClientMessage('not json')).toEqual({ error: 'message must be JSON' });
        expect(parseClientMessage('null')).toEqual({ error: 'message must be an object' });
        expect(parseClientMessage('{"type":"hack"}')).toEqual({ error: 'unknown message type' });
    });

    test('ticker frames use the documented field names', () => {
        expect(
            toTickerMessage({
                symbol: 'BTCUSDT',
                lastPrice: 65000.5,
                bidPrice: 65000,
                askPrice: 65001,
                volume: 1234,
                priceChangePercent: -1.25,
            })
        ).toEqual({ type: 'ticker', symbol: 'BTCUSDT', price: 65000.5, change24h: -1.25, volume: 1234 });
    });
});
