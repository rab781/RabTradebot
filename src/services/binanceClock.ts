/**
 * Binance rejects signed requests whose timestamp is more than 1 s ahead of its
 * clock or older than recvWindow (error -1021). The computer's own clock can
 * drift that far, so signed requests use this corrected time instead.
 */
let offsetMs = 0;

/** Current time on Binance's clock, as last measured. */
export function binanceNow(): number {
    return Date.now() + offsetMs;
}

/** server - local, in ms. Positive when the computer's clock is behind. */
export function binanceClockOffsetMs(): number {
    return offsetMs;
}

/** Stores the offset from one server time reading, taken to be halfway through the request. */
export function recordServerTime(serverTime: number, requestedAt: number, receivedAt: number): number {
    if (!Number.isFinite(serverTime) || serverTime <= 0) throw new Error('Binance returned no server time');
    offsetMs = Math.round(serverTime - (requestedAt + receivedAt) / 2);
    return offsetMs;
}
