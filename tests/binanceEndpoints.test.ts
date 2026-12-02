import { isBinanceTestnetEnabled, resolveBinanceEndpoints } from '../src/services/binanceEndpoints';

const MAINNET_HOSTS = [
    'api.binance.com',
    'stream.binance.com',
    'ws-api.binance.com',
    'data-api.binance.vision',
    'data-stream.binance.vision',
    'fapi.binance.com',
    'fstream.binance.com',
];

describe('resolveBinanceEndpoints', () => {
    test('mainnet by default when BINANCE_TESTNET is unset', () => {
        const e = resolveBinanceEndpoints({});
        expect(e.testnet).toBe(false);
        expect(e.spotRestBaseUrl).toBe('https://api.binance.com');
        expect(e.spotWsApiUrl).toBe('wss://ws-api.binance.com:443/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://fapi.binance.com');
        expect(e.futuresWsBaseUrl).toBe('wss://fstream.binance.com');
        expect(e.spotPublicRestBaseUrl).toBe('https://data-api.binance.vision');
        expect(e.spotPublicDataRestBaseUrl).toBe('https://data-api.binance.vision');
        expect(e.spotMarketWsBaseUrl).toBe('wss://stream.binance.com:9443');
        expect(e.spotDataStreamBaseUrl).toBe('wss://data-stream.binance.vision');
        expect(e.futuresPublicRestBaseUrl).toBe('https://fapi.binance.com');
        expect(e.futuresPublicWsBaseUrl).toBe('wss://fstream.binance.com');
    });

    test('private endpoints switch to testnet when BINANCE_TESTNET=true', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: 'true' });
        expect(e.testnet).toBe(true);
        expect(e.spotRestBaseUrl).toBe('https://testnet.binance.vision');
        expect(e.spotWsApiUrl).toBe('wss://ws-api.testnet.binance.vision/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://testnet.binancefuture.com');
        expect(e.futuresWsBaseUrl).toBe('wss://stream.binancefuture.com');
    });

    test('public market data stays on mainnet even when BINANCE_TESTNET=true', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: 'true' });
        expect(e.spotPublicRestBaseUrl).toBe('https://data-api.binance.vision');
        expect(e.spotPublicDataRestBaseUrl).toBe('https://data-api.binance.vision');
        expect(e.spotMarketWsBaseUrl).toBe('wss://stream.binance.com:9443');
        expect(e.spotDataStreamBaseUrl).toBe('wss://data-stream.binance.vision');
        expect(e.futuresPublicRestBaseUrl).toBe('https://fapi.binance.com');
        expect(e.futuresPublicWsBaseUrl).toBe('wss://fstream.binance.com');
    });

    test('no testnet host is used for public market data', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: '1' });
        const publicValues = [
            e.spotPublicRestBaseUrl,
            e.spotPublicDataRestBaseUrl,
            e.spotMarketWsBaseUrl,
            e.spotDataStreamBaseUrl,
            e.futuresPublicRestBaseUrl,
            e.futuresPublicWsBaseUrl,
        ].join(' ');
        ['testnet', 'binancefuture'].forEach((host) => expect(publicValues).not.toContain(host));
    });

    test('no mainnet host is used for private trading endpoints in testnet mode', () => {
        const e = resolveBinanceEndpoints({ BINANCE_TESTNET: '1' });
        const privateValues = [e.spotRestBaseUrl, e.spotWsApiUrl, e.futuresRestBaseUrl, e.futuresWsBaseUrl].join(' ');
        MAINNET_HOSTS.forEach((host) => expect(privateValues).not.toContain(host));
    });

    test('accepts 1, yes and TRUE, and rejects other values', () => {
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: '1' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'yes' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'TRUE' })).toBe(true);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: 'false' })).toBe(false);
        expect(isBinanceTestnetEnabled({ BINANCE_TESTNET: '' })).toBe(false);
    });

    test('explicit BINANCE_BASE_URL overrides private and public REST roots', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_BASE_URL: 'https://proxy.example.com/',
        });
        expect(e.spotRestBaseUrl).toBe('https://proxy.example.com');
        expect(e.spotPublicRestBaseUrl).toBe('https://proxy.example.com');
    });

    test('BINANCE_PUBLIC_BASE_URL overrides only the public REST root', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_PUBLIC_BASE_URL: 'https://public-proxy.example.com/',
        });
        expect(e.spotPublicRestBaseUrl).toBe('https://public-proxy.example.com');
        expect(e.spotRestBaseUrl).toBe('https://testnet.binance.vision');
    });

    test('explicit WS API and futures overrides win over testnet defaults', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_WS_API_URL: 'wss://custom.example.com/ws-api/v3',
            BINANCE_FUTURES_BASE_URL: 'https://fapi-proxy.example.com',
        });
        expect(e.spotWsApiUrl).toBe('wss://custom.example.com/ws-api/v3');
        expect(e.futuresRestBaseUrl).toBe('https://fapi-proxy.example.com');
    });

    test('BINANCE_TESTNET_URL overrides only the testnet REST root', () => {
        const e = resolveBinanceEndpoints({
            BINANCE_TESTNET: 'true',
            BINANCE_TESTNET_URL: 'https://alt-testnet.example.com/',
        });
        expect(e.spotRestBaseUrl).toBe('https://alt-testnet.example.com');
        expect(e.spotPublicRestBaseUrl).toBe('https://data-api.binance.vision');
    });
});
