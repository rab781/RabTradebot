// DOM helpers shared by every page. Same behaviour as the operator view's
// dashboard.js (setBadge, setBanner, addRow, addEmptyRow), typed.
import { display } from './format';

export type Tone = 'good' | 'warn' | 'bad' | 'neutral';

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (!node) throw new Error(`#${id} is missing`);
    return node as T;
}

export function setBadge(node: HTMLElement, value: string, tone: Tone): void {
    node.textContent = value;
    node.className = `badge ${tone}`;
}

export function setBanner(value: string, bad: boolean): void {
    const banner = byId('banner');
    banner.textContent = value;
    banner.className = bad ? 'banner bad' : 'banner good';
}

export function setText(node: HTMLElement, value: unknown): void {
    node.textContent = display(value);
}

export function clear(node: HTMLElement): void {
    node.replaceChildren();
}

/** A table cell: plain text, or text with a tone shown as a badge. */
export type Cell = string | { text: string; tone: Tone };

export function addRow(body: HTMLElement, values: Cell[]): void {
    const row = document.createElement('tr');
    for (const value of values) {
        const td = document.createElement('td');
        if (typeof value === 'string') {
            td.textContent = display(value);
        } else {
            const badge = document.createElement('span');
            setBadge(badge, value.text, value.tone);
            td.appendChild(badge);
        }
        row.appendChild(td);
    }
    body.appendChild(row);
}

export function addEmptyRow(body: HTMLElement, colspan: number, value: string): void {
    const row = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = colspan;
    td.className = 'empty';
    td.textContent = value;
    row.appendChild(td);
    body.appendChild(row);
}

/** Fills a <dl> with term/value rows, the operator view's key-value layout. */
export function fillList(node: HTMLElement, rows: Array<[string, Cell]>): void {
    clear(node);
    for (const [term, value] of rows) {
        const wrap = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        if (typeof value === 'string') {
            dd.textContent = display(value);
        } else {
            const badge = document.createElement('span');
            setBadge(badge, value.text, value.tone);
            dd.appendChild(badge);
        }
        wrap.append(dt, dd);
        node.appendChild(wrap);
    }
}

export function renderList(node: HTMLElement, items: string[], emptyText: string): void {
    clear(node);
    for (const value of items.length ? items : [emptyText]) {
        const li = document.createElement('li');
        li.textContent = value;
        node.appendChild(li);
    }
}

/** Static page markup. Only literal templates written in this codebase are passed here, never data. */
export function mountTemplate(container: HTMLElement, html: string): void {
    container.innerHTML = html;
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
