/**
 * Remembers which live session a user has running, so the bot can say after a
 * restart that it was cut off. It never starts a session: only the user does.
 */
const KEY = 'live_session';

export interface RememberedSession {
    symbol: string;
    startedAt: string; // ISO
}

export interface PreferenceStore {
    setUserPreference(userId: number, key: string, value: string): Promise<unknown>;
    getUsersByPreferenceKey(key: string): Promise<Array<{ userId: number; value: string }>>;
}

export class LiveSessionMemory {
    constructor(private readonly store: PreferenceStore) {}

    async remember(userId: number, symbol: string, startedAt: Date): Promise<void> {
        await this.store.setUserPreference(userId, KEY, JSON.stringify({ symbol, startedAt: startedAt.toISOString() }));
    }

    /** Called when the user stops the session on purpose. */
    async forget(userId: number): Promise<void> {
        await this.store.setUserPreference(userId, KEY, '');
    }

    async listInterrupted(): Promise<Array<RememberedSession & { userId: number }>> {
        const rows = await this.store.getUsersByPreferenceKey(KEY);
        return rows.flatMap(({ userId, value }) => {
            try {
                const s = JSON.parse(value);
                return typeof s?.symbol === 'string' ? [{ userId, symbol: s.symbol, startedAt: String(s.startedAt) }] : [];
            } catch {
                return []; // empty: stopped on purpose
            }
        });
    }
}

export function formatInterruptedSession(s: RememberedSession): string {
    return (
        `⚠️ Bot baru menyala lagi, dan sesi live ${s.symbol} terputus.\n` +
        `Entry baru tidak dicek sampai sesi dimulai lagi. Posisi yang masih terbuka tetap dipantau.\n\n` +
        `Mulai lagi: /livetrade start ${s.symbol} confirm\n` +
        `Hentikan pengingat ini: /livetrade stop`
    );
}
