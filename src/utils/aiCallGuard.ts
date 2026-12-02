/**
 * Bounds an external AI call with an explicit timeout and always reports one
 * of: done, timeout or error. Callers can then log a terminal state for every
 * start, so no "[START]" line is left without a matching outcome.
 */

export type AiCallOutcome<T> =
    | { status: 'done'; value: T; durationMs: number }
    | { status: 'timeout'; durationMs: number; timeoutMs: number }
    | { status: 'error'; error: string; durationMs: number };

export async function guardAiCall<T>(
    call: () => Promise<T>,
    timeoutMs: number,
    now: () => number = Date.now,
): Promise<AiCallOutcome<T>> {
    const startedAt = now();
    let timer: NodeJS.Timeout | undefined;

    const timeout = new Promise<'__timeout__'>((resolve) => {
        timer = setTimeout(() => resolve('__timeout__'), timeoutMs);
    });

    // The underlying request keeps running after a timeout; swallow its late
    // rejection so it cannot surface as an unhandled promise rejection.
    const work = Promise.resolve().then(call);
    work.catch(() => undefined);

    try {
        const winner = await Promise.race([work, timeout]);
        const durationMs = now() - startedAt;
        if (winner === '__timeout__') {
            return { status: 'timeout', durationMs, timeoutMs };
        }
        return { status: 'done', value: winner as T, durationMs };
    } catch (err: any) {
        return {
            status: 'error',
            error: err?.message ?? String(err),
            durationMs: now() - startedAt,
        };
    } finally {
        if (timer) clearTimeout(timer);
    }
}
