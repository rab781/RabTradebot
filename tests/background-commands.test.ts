import http from 'http';
import type { AddressInfo } from 'net';
import { Telegraf } from 'telegraf';
import { BACKGROUND_COMMANDS, commandName, runSlowCommandsInBackground } from '../src/services/backgroundCommands';

describe('commandName', () => {
    it('reads messages and menu buttons', () => {
        expect(commandName({ text: '/optimize BTCUSDT 60' })).toBe('optimize');
        expect(commandName({ text: '/Backtest@my_bot BTCUSDT' })).toBe('backtest');
        expect(commandName({ text: 'optimize please' })).toBeNull();
        expect(commandName({ callbackData: 'run:analyze' })).toBe('analyze');
        expect(commandName({ callbackData: 'close:abc' })).toBeNull();
        expect(commandName({})).toBeNull();
    });
});

it('never runs a trading command in the background', () => {
    for (const name of ['livetrade', 'cancelorder', 'papertrade', 'stoptrading', 'livestart', 'livestart_confirm', 'livestop']) {
        expect(BACKGROUND_COMMANDS.has(name)).toBe(false);
    }
});

describe('with the real Telegraf polling loop and a local stand-in for Telegram', () => {
    let server: http.Server;
    let bot: Telegraf;
    let queue: string[];
    let replies: string[];

    beforeEach(async () => {
        queue = [];
        replies = [];
        let id = 0;
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (d) => (body += d));
            req.on('end', () => {
                const method = req.url!.split('/').pop();
                let result: unknown = true;
                if (method === 'getMe') result = { id: 9, is_bot: true, first_name: 'b', username: 'b' };
                if (method === 'sendMessage') replies.push(JSON.parse(body).text);
                if (method === 'getUpdates') {
                    const text = queue.shift();
                    id++;
                    result = text === undefined ? [] : [{
                        update_id: id,
                        message: {
                            message_id: id, date: 1, text, chat: { id: 1, type: 'private' },
                            from: { id: 1, is_bot: false, first_name: 'x' },
                            entities: [{ type: 'bot_command', offset: 0, length: text.length }],
                        },
                    }];
                }
                setTimeout(() => res.setHeader('content-type', 'application/json').end(JSON.stringify({ ok: true, result })), 5);
            });
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const { port } = server.address() as AddressInfo;
        bot = new Telegraf('1:test', { telegram: { apiRoot: `http://127.0.0.1:${port}` } });
        bot.use(runSlowCommandsInBackground((err, ctx) => ctx.reply(`failed: ${(err as Error).message}`)));
    });

    afterEach(async () => {
        bot.stop();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
    });

    const until = async (check: () => boolean) => {
        for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
        expect(check()).toBe(true);
    };

    it('answers /livetrade while /optimize still runs, and refuses a second /optimize', async () => {
        let finish!: () => void;
        bot.command('optimize', async (ctx) => {
            await new Promise<void>((r) => (finish = r));
            await ctx.reply('optimize done');
        });
        bot.command('livetrade', (ctx) => ctx.reply('livetrade done'));
        queue.push('/optimize', '/livetrade', '/optimize');
        void bot.launch();

        await until(() => replies.length === 2);
        expect(replies[0]).toBe('livetrade done');
        expect(replies[1]).toContain('still running');
        finish();
        await until(() => replies.includes('optimize done'));
    });

    it('reports an error and lets the command start again', async () => {
        bot.command('backtest', () => Promise.reject(new Error('no data')));
        queue.push('/backtest', '/backtest');
        void bot.launch();
        await until(() => replies.length === 2);
        expect(replies.every((r) => r === 'failed: no data' || r.includes('still running'))).toBe(true);
        expect(replies[0]).toBe('failed: no data');
    });

    it('keeps trading commands in order', async () => {
        const order: string[] = [];
        bot.command('livetrade', async () => {
            const n = order.length;
            order.push(`start ${n}`);
            await new Promise((r) => setTimeout(r, 60));
            order.push(`end ${n}`);
        });
        queue.push('/livetrade', '/livetrade');
        void bot.launch();
        await until(() => order.length === 4);
        expect(order).toEqual(['start 0', 'end 0', 'start 2', 'end 2']);
    });
});
