import { isBinanceTestnetEnabled, resolveBinanceEndpoints } from '../src/services/binanceEndpoints';

describe('resolveBinanceEndpoints', () => {
    test('mainnet by default when BINANCE_TESTNET is unset', () => {
        const e = resolveBinanceEndpoints({});
        expect(e.testnet).toBe(false);
        expect(e.spotRestBaseUrl).toBe('https://api.binance.com');
        expect(e.spotPublicDataRestBaseUrl).toBe('https://data-api.binance.vision');
        expect(e.spotMarketWsBaseUrl).toBe('wss://stream.binance.com:9443');
        expect(e.spotDataStreamBaseUrl).toBe('wss://data-stream.binance.vision');
        expect(e.spotWsApiUrl).toBe('wss://ws-api.binance.com:443/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://fapi.binance.com');
        expect(e.futuresWsBaseUrl).toBe('wss://fstream.binance.com');
    });

    test('every endpoint switches to testnet when BINANCE_TESTNET=true', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: 'true' });
        expect(e.testnet).toBe(true);
        expect(e.spotRestBaseUrl).toBe('https://testnet.binance.vision');
        expect(e.spotPublicDataRestBaseUrl).toBe('https://testnet.binance.vision');
        expect(e.spotMarketWsBaseUrl).toBe('wss://stream.testnet.binance.vision:9443');
        expect(e.spotDataStreamBaseUrl).toBe('wss://stream.testnet.binance.vision:9443');
        expect(e.spotWsApiUrl).toBe('wss://ws-api.testnet.binance.vision/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://testnet.binancefuture.com');
        expect(e.futuresWsBaseUrl).toBe('wss://stream.binancefuture.com');
    });

    test('no mainnet host leaks into a testnet configuration', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: '1' });
        const all = Object.values(e).filter((v) => typeof v === 'string').join(' ');
        const mainnetHosts = [
            'api.binance.com',
            'stream.binance.com',
            'ws-api.binance.com',
            'data-api.binance.vision',
            'data-stream.binance.vision',
            'fapi.binance.com',
            'fstream.binance.com',
        ];
        mainnetHosts.forEach((host) => expect(all).not.toContain(host));
    });

    test('accepts 1, yes and TRUE, and rejects other values', () => {
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: '1' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'yes' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'TRUE' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'false' })).toBe(false);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: '' })).toBe(false);
    });

    test('explicit overrides win over testnet defaults', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_BASE_URL: 'https://proxy.example.com/',
            BINANCE_WS_API_URL: 'wss://custom.example.com/ws-api/v3',
            BINANCE_FUTURES_BASE_URL: 'https://fapi-proxy.example.com',
        });
        expect(e.spotRestBaseUrl).toBe('https://proxy.example.com');
        expect(e.spotWsApiUrl).toBe('wss://custom.example.com/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://fapi-proxy.example.com');
    });

    test('BINANCE_TESTNET_URL overrides only the testnet REST root', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_TESTNET_URL: 'https://alt-testnet.example.com/',
        });
        expect(e.spotRestBaseUrl).toBe('https://alt-testnet.example.com');
    });
});
