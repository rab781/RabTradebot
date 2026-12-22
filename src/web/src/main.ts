// F8-12/F8-13: dashboard shell. Hash routes, lazy-loaded pages, one refresh loop
// with the operator view's FRESH/STALE indicator and status banner.
import '../../../public/dashboard.css';
import './app.css';
import { startAlerts } from './alerts';
import { captureTokenFromUrl, describeApiError, getToken } from './api';
import { byId, setBadge, setBanner } from './ui';

export interface Page {
    title: string;
    subtitle: string;
    /** How often refresh() runs. The data counts as stale after three missed rounds. */
    pollMs: number;
    /** Banner text after a successful refresh. */
    loadedText: string;
    mount(container: HTMLElement): void;
    refresh(): Promise<void>;
    unmount?(): void;
}

type RouteName = 'dashboard' | 'portfolio' | 'backtest' | 'signals';

const ROUTES: Record<RouteName, () => Promise<{ createPage(): Page }>> = {
    dashboard: () => import('./pages/dashboard'),
    portfolio: () => import('./pages/portfolio'),
    backtest: () => import('./pages/backtest'),
    signals: () => import('./pages/signals'),
};

let current: { name: RouteName; page: Page } | null = null;
let pollTimer: number | null = null;
/** The page whose refresh is in flight. A refresh of a page navigated away from does not block the new one. */
let refreshingPage: Page | null = null;
let lastSuccessAt: number | null = null;
let navToken = 0;

function routeFromHash(): RouteName {
    const name = window.location.hash.replace(/^#\/?/, '').split(/[?/]/)[0];
    return (name in ROUTES ? name : 'dashboard') as RouteName;
}

function markNav(name: RouteName): void {
    document.querySelectorAll<HTMLAnchorElement>('.page-nav a[data-route]').forEach((a) => {
        if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
    });
}

function updateFreshness(): void {
    const badge = byId('freshnessBadge');
    if (!current || lastSuccessAt === null) {
        setBadge(badge, 'WAITING', 'neutral');
        return;
    }
    const stale = Date.now() - lastSuccessAt > current.page.pollMs * 3;
    setBadge(badge, stale ? 'STALE' : 'FRESH', stale ? 'warn' : 'good');
}

async function refresh(): Promise<void> {
    if (!current || refreshingPage === current.page) return;
    const active = current;
    const button = byId<HTMLButtonElement>('refreshButton');
    refreshingPage = active.page;
    button.disabled = true;
    try {
        await active.page.refresh();
        if (current !== active) return;
        lastSuccessAt = Date.now();
        setBanner(active.page.loadedText, false);
        byId('lastUpdated').textContent = `Last successful refresh: ${new Date(lastSuccessAt).toLocaleString()}`;
    } catch (error) {
        if (current !== active) return;
        setBanner(`Refresh failed: ${describeApiError(error)}`, true);
    } finally {
        if (refreshingPage === active.page) {
            refreshingPage = null;
            button.disabled = false;
        }
        updateFreshness();
    }
}

async function navigate(): Promise<void> {
    const name = routeFromHash();
    if (current?.name === name) return;
    const token = ++navToken;

    if (pollTimer !== null) window.clearInterval(pollTimer);
    pollTimer = null;
    current?.page.unmount?.();
    current = null;
    lastSuccessAt = null;
    markNav(name);
    updateFreshness();

    const { createPage } = await ROUTES[name]();
    if (token !== navToken) return; // a newer navigation won

    const page = createPage();
    current = { name, page };
    byId('pageTitle').textContent = page.title;
    byId('pageSubtitle').textContent = page.subtitle;
    document.title = `RabTradebot | ${page.title}`;
    const container = byId('page');
    container.replaceChildren();
    page.mount(container);

    if (!getToken()) {
        setBanner('Not signed in. Send /dashboard to the bot in Telegram and open the link it sends.', true);
        return;
    }
    setBanner('Loading…', false);
    void refresh();
    pollTimer = window.setInterval(() => void refresh(), page.pollMs);
}

document.addEventListener('DOMContentLoaded', () => {
    captureTokenFromUrl();
    startAlerts();
    byId('refreshButton').addEventListener('click', () => void refresh());
    window.addEventListener('hashchange', () => void navigate());
    window.setInterval(updateFreshness, 1000);
    void navigate();
});
