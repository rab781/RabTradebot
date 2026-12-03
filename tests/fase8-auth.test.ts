import { signJwt, verifyJwt, login, allowedUserIds, TOKEN_TTL_SECONDS } from '../src/api/auth';

const KEY = 'jwt-test-key-0123456789abcdef0123';
const ENV = {
    API_LOGIN_SECRET: 'login-test-secret-0123456789abcdef',
    API_JWT_SECRET: KEY,
    ADMIN_CHAT_ID: '111, 222',
} as unknown as NodeJS.ProcessEnv;
const NOW = 1_800_000_000;

describe('F8-9 JWT', () => {
    test('a freshly signed token verifies and carries the user id', () => {
        const { token } = signJwt('111', KEY, NOW);
        expect(verifyJwt(token, KEY, NOW + 10)).toMatchObject({ sub: '111', iat: NOW, exp: NOW + TOKEN_TTL_SECONDS });
    });

    test('token expires after 24 hours', () => {
        const { token } = signJwt('111', KEY, NOW);
        expect(verifyJwt(token, KEY, NOW + TOKEN_TTL_SECONDS - 1)).not.toBeNull();
        expect(verifyJwt(token, KEY, NOW + TOKEN_TTL_SECONDS)).toBeNull();
    });

    test('a wrong key is rejected', () => {
        const { token } = signJwt('111', KEY, NOW);
        expect(verifyJwt(token, 'another-key', NOW)).toBeNull();
    });

    test('a tampered payload is rejected', () => {
        const { token } = signJwt('111', KEY, NOW);
        const [h, , s] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ sub: '222', iat: NOW, exp: NOW + 999 })).toString('base64url');
        expect(verifyJwt(`${h}.${forged}.${s}`, KEY, NOW)).toBeNull();
    });

    test('alg none is rejected', () => {
        const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
        const body = Buffer.from(JSON.stringify({ sub: '111', iat: NOW, exp: NOW + 60 })).toString('base64url');
        expect(verifyJwt(`${header}.${body}.`, KEY, NOW)).toBeNull();
    });

    test('malformed input is rejected', () => {
        expect(verifyJwt('not-a-token', KEY, NOW)).toBeNull();
        expect(verifyJwt('a.b.c', KEY, NOW)).toBeNull();
    });
});

describe('F8-9 login', () => {
    test('fails closed with 503 when secrets are not configured', () => {
        const result = login('111', 'x', { ADMIN_CHAT_ID: '111' } as unknown as NodeJS.ProcessEnv, NOW);
        expect(result).toMatchObject({ ok: false, status: 503 });
    });

    test('accepts an allowed user id with the right login secret', () => {
        const result = login(222, ENV.API_LOGIN_SECRET, ENV, NOW);
        expect(result.ok).toBe(true);
        if (result.ok) expect(verifyJwt(result.token, KEY, NOW)?.sub).toBe('222');
    });

    test('rejects a wrong secret', () => {
        expect(login('111', 'wrong', ENV, NOW)).toMatchObject({ ok: false, status: 401 });
    });

    test('rejects a user id that is not in ADMIN_CHAT_ID', () => {
        expect(login('999', ENV.API_LOGIN_SECRET, ENV, NOW)).toMatchObject({ ok: false, status: 401 });
    });

    test('rejects a missing secret or user id', () => {
        expect(login(undefined, ENV.API_LOGIN_SECRET, ENV, NOW)).toMatchObject({ ok: false, status: 401 });
        expect(login('111', undefined, ENV, NOW)).toMatchObject({ ok: false, status: 401 });
    });

    test('ADMIN_CHAT_ID is split on commas and trimmed', () => {
        expect(allowedUserIds(ENV)).toEqual(['111', '222']);
    });
});
