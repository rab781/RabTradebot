// F8-18: price alerts kept in this browser and checked against the live price socket
// on every page. They only work while a dashboard tab is open.
import { activeSymbols, alertLimitError, checkAlerts, parseAlerts, PriceAlert } from './alertRules';
import { formatNumber } from './format';
import { setBanner } from './ui';
import { marketSocket } from './ws';

const STORAGE_KEY = 'rabtradebot.alerts';
const listeners = new Set<() => void>();
let alerts: PriceAlert[] = [];

export type NotificationState = 'on' | 'blocked' | 'ask' | 'unavailable';

/** Browsers only offer notifications on https and localhost. */
export function notificationState(): NotificationState {
    if (!('Notification' in window) || !window.isSecureContext) return 'unavailable';
    return Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'blocked' : 'ask';
}

export async function askForNotifications(): Promise<void> {
    if (notificationState() === 'ask') await Notification.requestPermission();
}

export function describeAlert(a: Pick<PriceAlert, 'symbol' | 'direction' | 'price'>): string {
    return `${a.symbol} ${a.direction === 'above' ? 'rises to' : 'falls to'} ${formatNumber(a.price)}`;
}

export function listAlerts(): PriceAlert[] {
    return alerts;
}

export function onAlertsChange(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** Returns an error message, or null when the alert was added. */
export function addAlert(symbol: string, direction: PriceAlert['direction'], price: number): string | null {
    const limit = alertLimitError(alerts, symbol);
    if (limit) return limit;
    // Not crypto.randomUUID: it is missing when the dashboard is opened over plain http.
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    save([...alerts, { id, symbol, direction, price, createdAt: new Date().toISOString(), triggeredAt: null, triggeredPrice: null }]);
    return null;
}

export function removeAlert(id: string): void {
    save(alerts.filter((a) => a.id !== id));
}

function changed(): void {
    marketSocket.watch('alerts', activeSymbols(alerts));
    for (const fn of listeners) fn();
}

function save(next: PriceAlert[]): void {
    alerts = next;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(alerts));
    changed();
}

function announce(a: PriceAlert): void {
    const text = `${describeAlert(a)}: price is ${formatNumber(a.triggeredPrice)}`;
    setBanner(`Price alert. ${text}`, false);
    if (notificationState() !== 'on') return;
    try {
        // The tag keeps two open tabs from showing the same alert twice.
        new Notification('RabTradebot price alert', { body: text, tag: a.id });
    } catch {
        // Some mobile browsers allow notifications only from a service worker; the banner and table still show it.
    }
}

export function startAlerts(): void {
    alerts = parseAlerts(window.localStorage.getItem(STORAGE_KEY));
    window.addEventListener('storage', (event) => {
        if (event.key !== STORAGE_KEY) return;
        alerts = parseAlerts(event.newValue);
        changed();
    });
    marketSocket.onTicker((msg) => {
        const result = checkAlerts(alerts, msg.symbol, msg.price, new Date().toISOString());
        if (!result.fired.length) return;
        save(result.alerts);
        result.fired.forEach(announce);
    });
    changed();
}
