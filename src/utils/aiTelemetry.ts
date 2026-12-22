import { AI_TIMING_SOURCE, getPrisma } from '../services/databaseService';
import { logger } from './logger';

export interface AiTiming {
    symbol: string;
    /** Which AI request this was, for example "real_news". */
    operation: string;
    durationMs: number;
    tokensUsed: number | null;
    /** Set when the request failed. */
    error?: string;
}

export function formatAiTiming(t: AiTiming): string {
    return (
        `[AI] [TIMING] symbol=${t.symbol} op=${t.operation} status=${t.error ? 'error' : 'done'} ` +
        `duration=${t.durationMs}ms tokens_used=${t.tokensUsed ?? 'unknown'}`
    );
}

/** F9-10: logs one AI request and stores it in ErrorLog. A failed write is logged and never reaches the caller. */
export async function recordAiTiming(t: AiTiming): Promise<void> {
    const line = formatAiTiming(t);
    logger.info(line);
    try {
        await getPrisma().errorLog.create({
            data: {
                level: t.error ? 'WARN' : 'INFO',
                source: AI_TIMING_SOURCE,
                symbol: t.symbol,
                message: line,
                metadata: JSON.stringify(t),
            },
        });
    } catch (error) {
        logger.warn(`[AI] [TIMING][PERSIST_ERROR] symbol=${t.symbol} message=${(error as Error).message}`);
    }
}
