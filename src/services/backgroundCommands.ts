import type { Context, MiddlewareFn } from 'telegraf';

/**
 * Telegraf asks for new messages only after every handler of the previous batch has finished,
 * so one slow command would hold back all others, including closing a live position.
 *
 * These read-only commands run in the background instead. Commands that trade are left out on
 * purpose: they must stay in order, or a "stop" could overtake the "start" sent before it.
 */
export const BACKGROUND_COMMANDS: ReadonlySet<string> = new Set([
    'analyze',
    'backtest',
    'chart',
    'download',
    'fullanalysis',
    'impact',
    'mlpredict',
    'news',
    'openclaw',
    'optimize',
    'pnews',
    'trainmodel',
]);

/** Command name of a message ("/optimize@bot BTCUSDT") or of a menu button ("run:analyze:BTCUSDT"). */
export function commandName(update: { text?: string; callbackData?: string }): string | null {
    const match = update.text !== undefined
        ? /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(update.text)
        : /^run:([a-z_]+)/i.exec(update.callbackData ?? '');
    return match ? match[1].toLowerCase() : null;
}

export function runSlowCommandsInBackground(
    onError: (error: unknown, ctx: Context) => unknown,
): MiddlewareFn<Context> {
    const running = new Set<string>();

    return async (ctx, next) => {
        const name = commandName({
            text: (ctx.message as { text?: string } | undefined)?.text,
            callbackData: (ctx.callbackQuery as { data?: string } | undefined)?.data,
        });
        if (!name || !BACKGROUND_COMMANDS.has(name)) return next();

        const key = `${ctx.chat?.id}:${name}`;
        if (running.has(key)) {
            if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => undefined);
            await ctx.reply(`⏳ /${name} is still running. Wait for its result before starting it again.`);
            return;
        }

        running.add(key);
        void (async () => {
            try {
                await next();
            } catch (error) {
                await onError(error, ctx);
            } finally {
                running.delete(key);
            }
        })().catch(() => undefined); // onError itself failed, for example because Telegram is unreachable
    };
}
