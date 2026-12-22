// F8-18: price alert rules, free of DOM and storage so they can be unit-tested.

export interface PriceAlert {
    id: string;
    symbol: string;
    direction: 'above' | 'below';
    price: number;
    createdAt: string; // ISO
    triggeredAt: string | null; // ISO
    triggeredPrice: number | null;
}

export const MAX_ALERTS = 20;
/** The bot's price socket takes 10 symbols per browser; the rest is left for open positions. */
export const MAX_ALERT_SYMBOLS = 5;

/** Reads stored alerts, dropping entries that are damaged or from another version. */
export function parseAlerts(raw: string | null): PriceAlert[] {
    if (!raw) return [];
    let data: unknown;
    try {
        data = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(data)) return [];
    return data
        .filter(
            (a): a is PriceAlert =>
                !!a &&
                typeof a.id === 'string' &&
                typeof a.symbol === 'string' &&
                /^[A-Z0-9]{5,20}$/.test(a.symbol) &&
                (a.direction === 'above' || a.direction === 'below') &&
                Number.isFinite(a.price) &&
                a.price > 0
        )
        .map((a) => ({
            ...a,
            createdAt: a.createdAt ?? new Date(0).toISOString(),
            triggeredAt: a.triggeredAt ?? null,
            triggeredPrice: a.triggeredPrice ?? null,
        }));
}

/** Symbols that still have an alert waiting. */
export function activeSymbols(alerts: PriceAlert[]): string[] {
    return [...new Set(alerts.filter((a) => a.triggeredAt === null).map((a) => a.symbol))];
}

/** Why an alert cannot be added, or null when it can. */
export function alertLimitError(alerts: PriceAlert[], symbol: string): string | null {
    if (alerts.length >= MAX_ALERTS) return `You already have ${MAX_ALERTS} alerts. Remove one first.`;
    const symbols = activeSymbols(alerts);
    if (!symbols.includes(symbol) && symbols.length >= MAX_ALERT_SYMBOLS) {
        return `Alerts can watch ${MAX_ALERT_SYMBOLS} symbols at once. Remove one first.`;
    }
    return null;
}

/** Marks the alerts a price sets off. Each alert fires once. */
export function checkAlerts(
    alerts: PriceAlert[],
    symbol: string,
    price: number,
    now: string
): { alerts: PriceAlert[]; fired: PriceAlert[] } {
    const fired: PriceAlert[] = [];
    const next = alerts.map((a) => {
        if (a.symbol !== symbol || a.triggeredAt !== null) return a;
        if (a.direction === 'above' ? price < a.price : price > a.price) return a;
        const hit = { ...a, triggeredAt: now, triggeredPrice: price };
        fired.push(hit);
        return hit;
    });
    return { alerts: fired.length ? next : alerts, fired };
}
