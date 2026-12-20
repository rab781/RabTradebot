import path from 'path';
import { applyTelegrafUploadFix } from '../src/utils/telegrafUploadFix';

// Telegraf's multipart builder is not in its package exports, so load it by file path.
function loadMultipartStream(): new (boundary: string) => NodeJS.ReadableStream & {
    addPart(part: { headers: Record<string, string>; body: unknown }): void;
} {
    const telegrafDir = path.resolve(__dirname, '../node_modules/telegraf');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(path.join(telegrafDir, 'lib/core/network/multipart-stream.js')).default;
}

function collect(stream: NodeJS.ReadableStream, timeoutMs = 2000): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = '';
        const timer = setTimeout(() => reject(new Error('multipart stream never ended')), timeoutMs);
        stream.on('data', (c: Buffer | string) => (body += Buffer.from(c).toString('latin1')));
        stream.on('end', () => {
            clearTimeout(timer);
            resolve(body);
        });
        stream.on('error', reject);
    });
}

describe('telegraf upload fix', () => {
    it('applies once and reports success', () => {
        expect(applyTelegrafUploadFix()).toBe(true);
        expect(applyTelegrafUploadFix()).toBe(true);
    });

    it('lets a multipart body with a text field and a file finish completely', async () => {
        applyTelegrafUploadFix();
        const MultipartStream = loadMultipartStream();
        const m = new MultipartStream('xyz');
        m.addPart({ headers: { 'content-disposition': 'form-data; name="chat_id"' }, body: '42' });
        m.addPart({
            headers: { 'content-disposition': 'form-data; name="photo"; filename="chart.png"' },
            body: Buffer.alloc(200_000, 7),
        });

        const body = await collect(m);

        expect(body.startsWith('--xyz\r\ncontent-disposition:form-data; name="chat_id"\r\n\r\n42\r\n--xyz\r\n')).toBe(true);
        expect(body.endsWith('\r\n--xyz--')).toBe(true);
        expect(body.split('\u0007').length - 1).toBe(200_000);
    });
});
