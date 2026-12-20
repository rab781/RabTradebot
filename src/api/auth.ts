/**
 * F8-9: simple API auth.
 *
 *  POST /api/auth/token  { userId, secret }  ->  { token, expiresAt }
 *  Every other /api/* route needs `Authorization: Bearer <token>`.
 *
 * Config (env):
 *  - API_LOGIN_SECRET  shared secret that must be sent at login
 *  - API_JWT_SECRET    HMAC key used to sign tokens (keep separate from the login secret)
 *  - ADMIN_CHAT_ID     Telegram user ids allowed to log in (comma-separated)
 *
 * If either secret is missing, login and every protected route fail closed with 503.
 * JWT is HS256 implemented with node:crypto so no extra dependency is needed.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { Request, Response, NextFunction } from 'express';

export const TOKEN_TTL_SECONDS = 24 * 60 * 60;

function b64url(input: Buffer | string): string {
    return Buffer.from(input).toString('base64url');
}

function hmac(key: string, data: string): string {
    return createHmac('sha256', key).update(data).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

export interface JwtPayload {
    sub: string;
    iat: number;
    exp: number;
}

export function signJwt(userId: string, key: string, nowSeconds: number = Math.floor(Date.now() / 1000)): { token: string; expiresAt: number } {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload: JwtPayload = { sub: userId, iat: nowSeconds, exp: nowSeconds + TOKEN_TTL_SECONDS };
    const body = b64url(JSON.stringify(payload));
    const signature = hmac(key, `${header}.${body}`);
    return { token: `${header}.${body}.${signature}`, expiresAt: payload.exp };
}

/** Returns the payload when the signature, algorithm and expiry are all valid; otherwise null. */
export function verifyJwt(token: string, key: string, nowSeconds: number = Math.floor(Date.now() / 1000)): JwtPayload | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, signature] = parts;

    let parsedHeader: { alg?: string; typ?: string };
    let payload: JwtPayload;
    try {
        parsedHeader = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
        payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    // Reject anything that is not HS256, which blocks the "alg: none" trick.
    if (parsedHeader.alg !== 'HS256') return null;
    if (!safeEqual(signature, hmac(key, `${header}.${body}`))) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
    if (typeof payload.sub !== 'string') return null;
    return payload;
}

/** Allowed Telegram ids from ADMIN_CHAT_ID (comma-separated). */
export function allowedUserIds(env: NodeJS.ProcessEnv = process.env): string[] {
    return (env.ADMIN_CHAT_ID || '')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
}

export type LoginResult =
    | { ok: true; token: string; expiresAt: number }
    | { ok: false; status: 401 | 503; error: string };

/** Login rules: both secrets configured, user id allowed, login secret matches. */
export function login(
    userId: unknown,
    secret: unknown,
    env: NodeJS.ProcessEnv = process.env,
    nowSeconds: number = Math.floor(Date.now() / 1000)
): LoginResult {
    const loginSecret = env.API_LOGIN_SECRET || '';
    const jwtKey = env.API_JWT_SECRET || '';
    if (!loginSecret || !jwtKey) {
        return { ok: false, status: 503, error: 'API auth is not configured (API_LOGIN_SECRET and API_JWT_SECRET)' };
    }
    const id = typeof userId === 'number' ? String(userId) : typeof userId === 'string' ? userId.trim() : '';
    const allowed = allowedUserIds(env);
    const idOk = id.length > 0 && allowed.some((a) => safeEqual(a, id));
    const secretOk = typeof secret === 'string' && safeEqual(secret, loginSecret);
    if (!idOk || !secretOk) {
        return { ok: false, status: 401, error: 'Invalid user id or secret' };
    }
    const { token, expiresAt } = signJwt(id, jwtKey, nowSeconds);
    return { ok: true, token, expiresAt };
}

/** Express middleware: requires a valid Bearer JWT. */
export function requireJwt(req: Request, res: Response, next: NextFunction): void {
    const jwtKey = process.env.API_JWT_SECRET || '';
    if (!jwtKey) {
        res.status(503).json({ error: 'API auth is not configured' });
        return;
    }
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const payload = match ? verifyJwt(match[1], jwtKey) : null;
    if (!payload) {
        res.status(401).json({ error: 'Valid bearer token required' });
        return;
    }
    res.locals.userId = payload.sub;
    next();
}

export type DashboardTokenResult =
    | { ok: true; token: string; expiresAt: number }
    | { ok: false; error: string };

/**
 * Issues a dashboard token for a Telegram user already trusted by the bot
 * (the /dashboard command). Only ids in ADMIN_CHAT_ID qualify, and only when
 * API_JWT_SECRET is set. No login secret is needed: Telegram identified the user.
 */
export function issueDashboardToken(
    telegramUserId: number | string,
    env: NodeJS.ProcessEnv = process.env,
    nowSeconds: number = Math.floor(Date.now() / 1000)
): DashboardTokenResult {
    const jwtKey = env.API_JWT_SECRET || '';
    if (!jwtKey) return { ok: false, error: 'API_JWT_SECRET is not set' };
    const id = String(telegramUserId).trim();
    if (!id || !allowedUserIds(env).includes(id)) return { ok: false, error: 'User is not an admin' };
    const { token, expiresAt } = signJwt(id, jwtKey, nowSeconds);
    return { ok: true, token, expiresAt };
}

/** Builds the dashboard link. The token goes in the URL fragment, which browsers never send to the server. */
export function dashboardUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
    const port = Number(env.WEB_PORT || 3000);
    const base = (env.WEB_DASHBOARD_URL || `http://localhost:${port}/dashboard/`).trim();
    const withSlash = base.endsWith('/') ? base : `${base}/`;
    return `${withSlash}#token=${encodeURIComponent(token)}`;
}
