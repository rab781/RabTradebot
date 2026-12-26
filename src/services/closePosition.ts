/**
 * Closing one live position by hand (F8-18). The request names a trade, not a
 * symbol: a confirm button left over from an old position can never sell a new one.
 */

export interface ClosableTrade {
    id: string;
    userId: number;
    symbol: string;
    quantity: number;
    entryPrice: number;
    status: string;
}

export interface ClosePositionDeps {
    getOpenLiveTrades(userId: number, symbol?: string): Promise<ClosableTrade[]>;
    getTradeById(id: string): Promise<{ status: string } | null>;
    executeExit(tradeId: string, reason: string): Promise<{ exitPrice: number; reason: string }>;
}

export type CloseResult =
    | { status: 'closed'; symbol: string; exitPrice: number; byExchangeStop: boolean }
    /** The exchange accepted the order, but it is not confirmed as fully filled. */
    | { status: 'pending'; symbol: string }
    | { status: 'not_open' };

export async function closePosition(deps: ClosePositionDeps, userId: number, tradeId: string): Promise<CloseResult> {
    const trade = (await deps.getOpenLiveTrades(userId)).find((t) => t.id === tradeId);
    if (!trade) return { status: 'not_open' };
    const exit = await deps.executeExit(trade.id, 'manual_close');
    const after = await deps.getTradeById(trade.id);
    if (after?.status !== 'CLOSED') return { status: 'pending', symbol: trade.symbol };
    return {
        status: 'closed',
        symbol: trade.symbol,
        exitPrice: exit.exitPrice,
        byExchangeStop: exit.reason === 'exchange_stop_loss',
    };
}

/** Symbol from the dashboard's Telegram link ("/start close_BTCUSDT"), or null for any other start. */
export function parseCloseStart(text: string): string | null {
    const match = /^\/start(?:@\w+)?\s+close_([A-Z0-9]{5,20})$/i.exec(text.trim());
    return match ? match[1].toUpperCase() : null;
}

export function formatCloseRequest(trade: ClosableTrade, price: number | null): string {
    const lines = [
        `📌 Tutup posisi ${trade.symbol}?`,
        `Jumlah: ${trade.quantity}`,
        `Harga entry: ${trade.entryPrice}`,
        `Harga sekarang: ${price ?? 'tidak tersedia'}`,
    ];
    if (price !== null) {
        const pnl = (price - trade.entryPrice) * trade.quantity;
        const pct = (price / trade.entryPrice - 1) * 100;
        const sign = pnl >= 0 ? '+' : '';
        lines.push(`Perkiraan P&L: ${sign}${pnl.toFixed(2)} USDT (${sign}${pct.toFixed(2)}%), belum termasuk fee`);
    }
    lines.push('', 'Bot akan menjual semuanya di harga pasar.');
    return lines.join('\n');
}

export function formatCloseResult(result: CloseResult, sessionActive: boolean): string {
    if (result.status === 'not_open') return 'ℹ️ Posisi ini sudah tidak terbuka. Tidak ada order yang dikirim.';
    if (result.status === 'pending') {
        return `⏳ Order jual ${result.symbol} sudah dikirim, tapi belum terkonfirmasi selesai. Bot terus mengeceknya. Lihat /liveportfolio.`;
    }
    const how = result.byExchangeStop ? 'sudah lebih dulu tertutup oleh stop loss di Binance' : 'ditutup';
    return (
        `✅ Posisi ${result.symbol} ${how} di harga ${result.exitPrice}.` +
        (sessionActive
            ? `\n\nSesi live masih berjalan dan bisa masuk lagi pada sinyal candle berikutnya. Untuk menghentikannya: /livetrade stop`
            : '')
    );
}
