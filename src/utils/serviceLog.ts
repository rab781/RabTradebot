/**
 * F9-16: one shape for service log lines, so they can be grepped together:
 *   [SVC:PublicCrypto] [FETCH] XRPUSDT klines 4h limit=100 -> 100 candles in 320ms
 */
export function svcLine(service: string, action: string, detail: string): string {
    return `[SVC:${service}] [${action}] ${detail}`;
}
