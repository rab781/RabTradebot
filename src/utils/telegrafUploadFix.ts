/**
 * Fix for Telegraf file uploads (sendPhoto, sendDocument, ...) hanging on newer Node.
 *
 * Telegraf 4 builds multipart bodies with `sandwich-stream`. Its handler reads only
 * one chunk per 'readable' event. On current Node releases the part stream then never
 * emits 'end', so the multipart body never finishes. Telegram waits, then closes the
 * socket after about 60 s ("socket hang up"). Plain text messages are unaffected
 * because they are sent as JSON.
 *
 * The patch drains the current part stream on every 'readable' event, which is the
 * documented way to consume a Readable in paused mode. It is idempotent and does
 * nothing if the library is missing or has changed shape.
 */

interface SandwichLike {
    currentStream: { read(): unknown } | null;
    push(chunk: unknown): boolean;
}

const PATCH_FLAG = '__rabtradebotDrainPatch';

export function applyTelegrafUploadFix(): boolean {
    let mod: { SandwichStream?: { prototype: Record<string, unknown> } };
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require('sandwich-stream');
    } catch {
        return false;
    }
    const proto = mod.SandwichStream?.prototype;
    if (!proto || typeof proto.currentStreamOnReadable !== 'function') return false;
    if (proto[PATCH_FLAG]) return true;

    proto.currentStreamOnReadable = function (this: SandwichLike): void {
        const source = this.currentStream;
        if (!source) return;
        let chunk: unknown;
        while ((chunk = source.read()) !== null && chunk !== undefined) {
            this.push(chunk);
        }
    };
    proto[PATCH_FLAG] = true;
    return true;
}

applyTelegrafUploadFix();
