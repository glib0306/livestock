/* Livestock IIMS shared client framework: DOM helpers, API client, auth, routing,
   WebSocket, tables, forms, modals and SVG charts. No dependencies, works offline.
   All text goes through textContent (never innerHTML with data) to avoid XSS.
   Compiled as a plain script (module "none"): the namespace becomes the global `IIMS`. */
namespace IIMS {
  // ------------------------------------------------------------------ types
  /** A record returned by the API (rows, summaries). */
  export type Row = Record<string, any>;
  /** Anything h() accepts as a child: nodes, text, numbers, nested arrays; null/undefined/false are skipped. */
  export type Child = Node | string | number | null | undefined | false | Child[];
  type Handler<E extends Event> = ((e: E) => unknown) | null | undefined;
  /** Element attributes for h(): `class`, `style` (object), `on*` handlers, `value`, `checked`, or any attribute. */
  export interface Attrs {
    [name: string]: unknown;
    class?: string | null;
    style?: Record<string, string | number> | string;
    onclick?: Handler<MouseEvent>;
    onmousedown?: Handler<MouseEvent>;
    onkeydown?: Handler<KeyboardEvent>;
    oninput?: Handler<Event>;
    onchange?: Handler<Event>;
    onsubmit?: Handler<Event>;
  }
  export type SvgAttrs = Record<string, string | number | null | undefined>;
  export type SvgChild = Node | string | number | null | undefined;

  /** Error thrown by api(): carries the HTTP status and the JSON body. */
  export interface ApiError extends Error { status?: number; data?: Row | null }

  export interface User { id: number; username: string; full_name: string; role: string; status?: string; must_change_password?: boolean | number }
  export type Permission = 'none' | 'read' | 'write';
  /** A page render function: may return a cleanup function, called on navigation. */
  export type PageRender = (el: HTMLElement, params: string[]) => void | (() => void) | Promise<void | (() => void)>;
  export interface NavPage { id: string; label: string; icon: string; tag?: string; render: PageRender }
  export interface NavSeparator { sep: string }
  export type NavEntry = NavPage | NavSeparator;
  /** Configuration passed to boot() by each application. */
  export interface AppConfig {
    app: string;          // erp | mes | cps | server (WebSocket app id, menu)
    module?: string;      // permission module (defaults to app)
    system: string;       // short name shown in the header
    theme: string;
    icon?: string;
    subtitle: string;
    brandSub?: string;
    nav: NavEntry[];
  }
  export interface Subscription { prefix: string; fn: (data: Row, topic: string) => void }
  export interface State {
    token: string | null;
    user: User | null;
    perms: Record<string, Permission>;
    cfg: AppConfig | null;
    ws: WebSocket | null;
    wsOk: boolean;
    subs: Subscription[];
    pageSubs: Subscription[];
    cleanup: (() => void) | null;
    nav?: HTMLElement;
    main?: HTMLElement;
    pageTitle?: HTMLElement;
  }

  export interface ModalAction { label: string; kind?: string; onClick: (close: () => void) => unknown }
  export interface ModalOptions { title: string; body: Child; icon?: string; wide?: boolean; locked?: boolean; actions?: ModalAction[]; onClose?: () => void }

  export type FieldValue = string | number | boolean | null;
  export type FormValues = Record<string, FieldValue>;
  export type FieldOption = string | number | { value: string | number; label: string };
  export interface SectionField { type: 'section'; label: string }
  export interface InputField {
    name: string;
    label: string;
    type?: 'text' | 'number' | 'password' | 'email' | 'date' | 'time' | 'datetime-local' | 'select' | 'textarea' | 'checkbox';
    options?: FieldOption[];
    required?: boolean;
    placeholder?: string;
    help?: string;
    full?: boolean;
    min?: number;
    max?: number;
    step?: string | number;
    autocomplete?: string;
    readonly?: boolean;
    default?: FieldValue;
  }
  /** A form field for formFields()/formModal(). */
  export type Field = SectionField | InputField;
  export type FormInput = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  export interface Form { el: HTMLDivElement; inputs: Record<string, FormInput>; read: () => FormValues }
  export interface FormModalOptions<R> {
    title: string;
    fields: Field[];
    values?: Row;
    icon?: string;
    intro?: string | null;
    wide?: boolean;
    locked?: boolean;
    danger?: boolean;
    submitLabel?: string;
    onSubmit: (values: FormValues) => Promise<R>;
    success?: string | ((result: R) => string);
  }

  /** A table column: `key` reads the row directly, `render` builds the cell. */
  export interface Column<T = Row> { key?: string; label: string; render?: (row: T, index: number) => Child; num?: boolean; nowrap?: boolean }
  export interface TableOptions<T = Row> { empty?: string; onRow?: (row: T) => void }
  export interface CsvColumn { key?: string; label: string; value?: (row: Row) => unknown }

  /** A chart series; colours come from slot() so they follow the entity, never its rank. */
  export interface Series { name: string; color: string; values: (number | null)[] }
  export interface ChartOptions { height?: number; title?: string; fmt?: (v: number | null | undefined) => string }
  export interface BarOptions extends ChartOptions { stacked?: boolean }
  export interface LineOptions extends ChartOptions { zero?: boolean; area?: boolean }
  export interface DonutSlice { label: string; value: number; color: string }

  // ------------------------------------------------------------------ DOM
  export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...kids: Child[]): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') el.className = String(v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
        else if (k === 'value') (el as unknown as { value: unknown }).value = v;
        else if (k === 'checked') (el as unknown as { checked: boolean }).checked = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, kids);
    return el;
  }
  function append<T extends Node>(el: T, kids: Child[]): T {
    for (const c of kids) {
      if (c == null || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const SVGNS = 'http://www.w3.org/2000/svg';
  export function s(tag: string, attrs?: SvgAttrs | null, ...kids: SvgChild[]): SVGElement {
    const el = document.createElementNS(SVGNS, tag);
    const a = attrs || {};
    for (const k of Object.keys(a)) { const v = a[k]; if (v != null) el.setAttribute(k, String(v)); }
    for (const c of kids) if (c != null) el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  export function clear<T extends Node>(el: T): T { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  // ------------------------------------------------------------------ icons (24px stroke)
  const ICONS: Record<string, string> = {
    home: 'M3 11l9-7 9 7M5 10v10h14V10M10 20v-6h4v6',
    cow: 'M4 9c0-2 1-3 3-3h10c2 0 3 1 3 3v3c0 2-1 3-3 3v4h-2v-3H9v3H7v-4c-2 0-3-1-3-3zM7 6L5 3M17 6l2-3M9 11h.01M15 11h.01',
    tag: 'M3 12V4h8l10 10-8 8L3 12zM7.5 7.5h.01',
    layers: 'M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17l9 5 9-5',
    tree: 'M6 4h4v4H6zM14 4h4v4h-4zM10 16h4v4h-4zM8 8v3h8V8M12 11v5',
    heart: 'M12 20s-7-4.5-7-10a4 4 0 017-2.6A4 4 0 0119 10c0 5.5-7 10-7 10z',
    scale: 'M5 20h14l-2-12H7L5 20zM9 8a3 3 0 016 0M12 11v3l2 1',
    swap: 'M7 7h13l-4-4M17 17H4l4 4',
    chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
    file: 'M14 3H6v18h12V7l-4-4zM14 3v4h4M9 13h6M9 17h6',
    gear: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1A1.7 1.7 0 009 19.4a1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1A1.7 1.7 0 004.6 15a1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1A1.7 1.7 0 004.6 9a1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1A1.7 1.7 0 009 4.6 1.7 1.7 0 0010 3.1V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1A1.7 1.7 0 0019.4 9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z',
    users: 'M16 20v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 10a4 4 0 100-8 4 4 0 000 8zM22 20v-2a4 4 0 00-3-3.9M16 2.1a4 4 0 010 7.8',
    building: 'M4 21V5l8-3v19M12 8h8v13M7 9h2M7 13h2M7 17h2M15 12h2M15 16h2M2 21h20',
    farm: 'M3 21V10l9-6 9 6v11M9 21v-6h6v6M3 21h18',
    box: 'M21 8l-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8M12 13v8',
    cart: 'M3 3h2l3 12h11l2-8H6M9 20a1 1 0 100-2 1 1 0 000 2zM18 20a1 1 0 100-2 1 1 0 000 2z',
    dollar: 'M12 2v20M17 6H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6',
    bag: 'M6 7h12l1 14H5L6 7zM9 7a3 3 0 016 0',
    db: 'M12 3c5 0 8 1.3 8 3s-3 3-8 3-8-1.3-8-3 3-3 8-3zM4 6v12c0 1.7 3 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3 3 8 3s8-1.3 8-3',
    server: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01',
    wifi: 'M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0M2 9a15 15 0 0120 0M12 20h.01',
    chip: 'M7 7h10v10H7zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4',
    link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
    shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3zM9 12l2 2 4-4',
    log: 'M14 3H6v18h12V7l-4-4zM9 12h6M9 16h4M14 3v4h4',
    backup: 'M12 3c5 0 8 1.3 8 3s-3 3-8 3-8-1.3-8-3 3-3 8-3zM4 6v6c0 1.7 3 3 8 3M20 6v4M16 18l3 3 3-3M19 13v8',
    code: 'M8 7l-5 5 5 5M16 7l5 5-5 5M13 4l-2 16',
    brain: 'M9 3a3 3 0 00-3 3 3 3 0 00-2 5 3 3 0 001 5 3 3 0 005 3V3H9zM15 3a3 3 0 013 3 3 3 0 012 5 3 3 0 01-1 5 3 3 0 01-5 3V3h1z',
    signal: 'M12 20v-6M8 16a5 5 0 010-6M16 16a5 5 0 000-6M5 19a9 9 0 010-12M19 19a9 9 0 000-12M12 12h.01',
    thermo: 'M14 14.8V4a2 2 0 10-4 0v10.8a4 4 0 104 0z',
    camera: 'M3 8h4l2-3h6l2 3h4v12H3zM12 17a4 4 0 100-8 4 4 0 000 8z',
    feed: 'M5 8h14l-2 12H7L5 8zM8 8V5a4 4 0 018 0v3M10 13h4',
    plus: 'M12 5v14M5 12h14',
    edit: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
    download: 'M12 3v12M7 10l5 5 5-5M4 21h16',
    upload: 'M12 21V9M7 14l5-5 5 5M4 3h16',
    search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM21 21l-5-5',
    refresh: 'M20 11a8 8 0 00-14.9-3M4 4v4h4M4 13a8 8 0 0014.9 3M20 20v-4h-4',
    check: 'M5 12l5 5 9-10',
    x: 'M6 6l12 12M18 6L6 18',
    alert: 'M12 3l10 18H2L12 3zM12 10v4M12 17h.01',
    clock: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2',
    user: 'M20 21a8 8 0 00-16 0M12 13a5 5 0 100-10 5 5 0 000 10z',
    logout: 'M9 21H5V3h4M16 17l5-5-5-5M21 12H9',
    key: 'M15 7a4 4 0 11-3.9 5H3v3h3v3h3v-3h2.1A4 4 0 0115 7z',
    lock: 'M6 11h12v10H6zM8 11V7a4 4 0 018 0v4',
    play: 'M7 4l13 8-13 8V4z',
    dna: 'M7 3c0 6 10 6 10 12s-10 6-10 6M17 3c0 6-10 6-10 12M8 7h8M8 17h8',
    grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
    activity: 'M3 12h4l3-8 4 16 3-8h4',
    copy: 'M9 9h11v11H9zM5 15H4V4h11v1'
  };
  export function icon(name: string, size?: number): SVGElement {
    return s('svg', { viewBox: '0 0 24 24', width: size || 18, height: size || 18, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      s('path', { d: ICONS[name] || ICONS.grid }));
  }

  // ------------------------------------------------------------------ format
  type DateLike = string | number | Date | null | undefined;
  export const fmt = {
    num: (v: unknown, d?: number): string => (v == null || v === '' || isNaN(Number(v)) ? '–' : Number(v).toLocaleString(undefined, { minimumFractionDigits: d || 0, maximumFractionDigits: d == null ? 2 : d })),
    money: (v: unknown): string => (v == null ? '–' : '$' + Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
    pct: (v: unknown, d?: number): string => (v == null ? '–' : `${(Number(v) * 100).toFixed(d == null ? 1 : d)}%`),
    date: (v: unknown): string => (v ? String(v).slice(0, 10) : '–'),
    dt: (v: DateLike): string => { if (!v) return '–'; const d = new Date(v); if (isNaN(d.getTime())) return String(v); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; },
    time: (v: DateLike): string => fmt.dt(v).slice(11),
    bytes: (b: number | null | undefined): string => { if (b == null) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let n = Number(b); while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; },
    dur: (sec: number | null | undefined): string => { sec = Math.round(sec || 0); const d = Math.floor(sec / 86400); const hh = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60); return d ? `${d} d ${hh} h ${m} m` : hh ? `${hh} h ${m} m` : `${m} m ${sec % 60} s`; },
    age: (birth: string | null | undefined): string => { if (!birth) return '–'; const b = new Date(birth + 'T00:00:00'); const n = new Date(); let m = (n.getFullYear() - b.getFullYear()) * 12 + n.getMonth() - b.getMonth(); if (n.getDate() < b.getDate()) m--; if (m < 0) return '–'; return `${Math.floor(m / 12)}Y ${m % 12}M`; },
    sex: (x: unknown): string => (x === 'M' ? '♂ Male' : x === 'F' ? '♀ Female' : '–')
  };
  export function today(): string { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }

  // ------------------------------------------------------------------ API
  const TOKEN_KEY = 'iims.token';
  export const state: State = { token: localStorage.getItem(TOKEN_KEY), user: null, perms: {}, cfg: null, ws: null, wsOk: false, subs: [], pageSubs: [], cleanup: null };

  /** Call the REST API. The type parameter describes the JSON response (default: a Row). */
  export async function api<T = Row>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const opts: RequestInit = { method, headers };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let res: Response;
    try { res = await fetch('/api' + path, opts); } catch (e) { throw new Error('Cannot reach the IIMS server. Check the LAN connection.'); }
    let data: Row | null = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (res.status === 401 && path !== '/auth/login') { setToken(null); showLogin('Your session expired. Please sign in again.'); throw new Error('Not signed in'); }
    if (res.status === 403 && data && data.code === 'PASSWORD_CHANGE_REQUIRED') { changePassword(true); throw new Error('Password change required'); }
    if (!res.ok) { const e: ApiError = new Error((data && data.error) || `Request failed (${res.status})`); e.status = res.status; e.data = data; throw e; }
    return data as T;
  }
  /** GET with an optional query object (empty and null values are dropped). */
  export function get<T = Row>(p: string, q?: Record<string, unknown>): Promise<T> {
    return api<T>('GET', p + (q ? '?' + new URLSearchParams(Object.entries(q).filter((x) => x[1] !== '' && x[1] != null).map((x): [string, string] => [x[0], String(x[1])])).toString() : ''));
  }
  function setToken(t: string | null): void { state.token = t; if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); }
  export function can(module: string, level: 'read' | 'write'): boolean { const p = state.perms[module] || 'none'; return level === 'write' ? p === 'write' : p !== 'none'; }

  // ------------------------------------------------------------------ toasts & modals
  let toastBox: HTMLDivElement | null = null;
  export function toast(msg: Child, kind?: 'good' | 'warn' | 'bad' | 'info' | string): void {
    if (!toastBox) { toastBox = h('div', { class: 'toasts' }); document.body.appendChild(toastBox); }
    const t = h('div', { class: 'toast ' + (kind || ''), role: 'status' }, msg);
    toastBox.appendChild(t);
    setTimeout(() => t.remove(), kind === 'bad' ? 7000 : 3500);
  }
  /** Open a dialog; returns its close function. */
  export function modal(opts: ModalOptions): () => void {
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); if (opts.onClose) opts.onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !opts.locked) close(); };
    const foot = (opts.actions || []).map((a) => h('button', { class: 'btn ' + (a.kind || ''), onclick: () => a.onClick(close) }, a.label));
    const m = h('div', { class: 'modal' + (opts.wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-h' }, opts.icon ? icon(opts.icon) : null, h('h3', null, opts.title), opts.locked ? null : h('button', { class: 'icon-btn x', 'aria-label': 'Close', onclick: close }, icon('x'))),
      h('div', { class: 'modal-b' }, opts.body),
      foot.length ? h('div', { class: 'modal-f' }, foot) : null);
    const back: HTMLDivElement = h('div', { class: 'modal-back', onmousedown: (e: MouseEvent) => { if (e.target === back && !opts.locked) close(); } }, m);
    document.body.appendChild(back);
    document.addEventListener('keydown', onKey);
    const first = m.querySelector<HTMLElement>('input, select, textarea');
    if (first) setTimeout(() => first.focus(), 30);
    return close;
  }
  function confirmBox(title: string, text: string, okLabel?: string, danger?: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      modal({ title, body: h('p', null, text), onClose: () => resolve(false),
        actions: [{ label: 'Cancel', onClick: (c) => c() }, { label: okLabel || 'Confirm', kind: danger ? 'danger' : 'primary', onClick: (c) => { resolve(true); c(); } }] });
    });
  }
  /** Ask for confirmation; resolves true when confirmed. */
  export const confirm = confirmBox;

  // ------------------------------------------------------------------ forms
  export function formFields(fields: Field[], values?: Row | null): Form {
    const vals: Row = values || {};
    const inputs: Record<string, FormInput> = {};
    const grid = h('div', { class: 'form-grid' });
    for (const f of fields) {
      if (f.type === 'section') { grid.appendChild(h('div', { class: 'full muted', style: { fontWeight: 600, marginTop: '4px' } }, f.label)); continue; }
      const v = vals[f.name] != null ? vals[f.name] : f.default != null ? f.default : '';
      let input: FormInput;
      if (f.type === 'select') {
        input = h('select', { name: f.name, required: f.required }, f.placeholder != null ? h('option', { value: '' }, f.placeholder) : null,
          (f.options || []).map((o) => { const ov = typeof o === 'object' ? o.value : o; return h('option', { value: ov }, typeof o === 'object' ? o.label : o); }));
        input.value = v == null ? '' : String(v);
      } else if (f.type === 'textarea') input = h('textarea', { name: f.name, placeholder: f.placeholder, required: f.required }, v);
      else if (f.type === 'checkbox') input = h('input', { type: 'checkbox', name: f.name, checked: !!v });
      else input = h('input', { type: f.type || 'text', name: f.name, value: v, placeholder: f.placeholder, required: f.required, min: f.min, max: f.max, step: f.step, autocomplete: f.autocomplete || 'off' });
      if (f.readonly) input.disabled = true;
      inputs[f.name] = input;
      const wrap = f.type === 'checkbox'
        ? h('label', { class: 'check' + (f.full ? ' full' : '') }, input, f.label)
        : h('div', { class: 'field' + (f.full ? ' full' : '') }, h('label', null, f.label + (f.required ? ' *' : '')), input, f.help ? h('div', { class: 'help' }, f.help) : null);
      grid.appendChild(wrap);
    }
    const read = (): FormValues => {
      const o: FormValues = {};
      for (const f of fields) {
        if (f.type === 'section') continue;
        const i = inputs[f.name]; if (!i) continue;
        if (f.type === 'checkbox') o[f.name] = (i as HTMLInputElement).checked;
        else if (f.type === 'number') o[f.name] = i.value === '' ? null : Number(i.value);
        else o[f.name] = i.value.trim() === '' ? null : i.value.trim();
      }
      return o;
    };
    return { el: grid, inputs, read };
  }
  /** Dialog with a form; validates required fields, shows errors inline. Returns the close function. */
  export function formModal<R>(opts: FormModalOptions<R>): () => void {
    const f = formFields(opts.fields, opts.values);
    const err = h('div', { class: 'err', role: 'alert' });
    const body = h('div', null, opts.intro ? h('p', { class: 'muted', style: { marginTop: 0 } }, opts.intro) : null, f.el, err);
    let busy = false;
    const submit = async (close: () => void) => {
      if (busy) return;
      err.textContent = '';
      const vals = f.read();
      const missing = opts.fields.filter((x): x is InputField => x.type !== 'section' && !!x.required && (vals[x.name] == null || vals[x.name] === ''));
      if (missing.length) { err.textContent = 'Please fill in: ' + missing.map((x) => x.label).join(', '); return; }
      busy = true;
      try {
        const r = await opts.onSubmit(vals); close();
        if (opts.success) toast(typeof opts.success === 'function' ? opts.success(r) : opts.success, 'good');
      } catch (e) { err.textContent = (e as Error).message; } finally { busy = false; }
    };
    const cancel: ModalAction = opts.locked ? { label: 'Sign out', onClick: (c) => { c(); logout(); } } : { label: 'Cancel', onClick: (c) => c() };
    const close = modal({ title: opts.title, icon: opts.icon, wide: opts.wide, locked: opts.locked, body, actions: [cancel, { label: opts.submitLabel || 'Save', kind: opts.danger ? 'danger' : 'primary', onClick: submit }] });
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.target as Element).tagName === 'INPUT') { e.preventDefault(); submit(close); } });
    return close;
  }

  // ------------------------------------------------------------------ tables
  export function table<T = Row>(columns: Column<T>[], rows: T[] | null | undefined, opts?: TableOptions<T>): HTMLDivElement {
    const o = opts || {};
    if (!rows || !rows.length) return h('div', { class: 'empty' }, o.empty || 'No records');
    const onRow = o.onRow;
    return h('div', { class: 'table-wrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, columns.map((c) => h('th', { class: c.num ? 'num' : null }, c.label)))),
      h('tbody', null, rows.map((r, i) => h('tr', { class: onRow ? 'clickable' : null, onclick: onRow ? (e: MouseEvent) => { if (!(e.target as Element).closest('button, a, input, select')) onRow(r); } : null },
        columns.map((c) => {
          const v: Child = c.render ? c.render(r, i) : ((r as unknown as Row)[c.key as string] as Child);
          // Short values (codes, dates, IDs) never break across lines; long text still wraps.
          const short = c.nowrap || (typeof v !== 'object' || v === null ? String(v == null ? '' : v).length <= 28 : ((v as Node).textContent || '').length <= 28);
          return h('td', { class: (c.num ? 'num ' : '') + (short ? 'nowrap' : '') }, v == null || v === '' ? '–' : v);
        }))))));
  }
  export function pager(total: number, page: number, size: number, onPage: (page: number) => void): HTMLDivElement {
    const pages = Math.max(1, Math.ceil(total / size));
    const pbtn = (label: string, p: number, active: boolean, dis?: boolean) => h('button', { class: active ? 'active' : null, disabled: dis, onclick: () => onPage(p) }, label);
    const nums: HTMLElement[] = [];
    const add = (p: number) => nums.push(pbtn(String(p), p, p === page));
    const lo = Math.max(1, page - 2); const hi = Math.min(pages, page + 2);
    if (lo > 1) { add(1); if (lo > 2) nums.push(h('span', null, '…')); }
    for (let p = lo; p <= hi; p++) add(p);
    if (hi < pages) { if (hi < pages - 1) nums.push(h('span', null, '…')); add(pages); }
    const from = total ? (page - 1) * size + 1 : 0;
    return h('div', { class: 'pager' }, `Showing ${from} – ${Math.min(total, page * size)} of ${fmt.num(total)} records`,
      h('div', { class: 'pages' }, pbtn('‹', page - 1, false, page <= 1), nums, pbtn('›', page + 1, false, page >= pages)));
  }

  // ------------------------------------------------------------------ building blocks
  export function kpi(label: string, value: Child, iconName?: string | null, color?: string | null, sub?: Child): HTMLDivElement {
    return h('div', { class: 'kpi c-' + (color || 'blue') }, h('div', { class: 'kpi-icon' }, icon(iconName || 'chart', 24)),
      h('div', { style: { minWidth: 0 } }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null));
  }
  export function panel(title: Child, iconName: string | null, body: Child, tools?: Child, extra?: Attrs | null): HTMLElement {
    return h('section', Object.assign({ class: 'panel' }, extra || {}),
      title ? h('div', { class: 'panel-head' }, h('div', { class: 'panel-title' }, iconName ? icon(iconName) : null, title), tools ? h('div', { class: 'tools' }, tools) : null) : null, body);
  }
  export function pageHead(iconName: string, title: string, sub?: string | null, actions?: Child): HTMLDivElement {
    return h('div', { class: 'page-head' }, h('span', { class: 'ph-icon' }, icon(iconName, 34)),
      h('div', null, h('h1', null, title), sub ? h('div', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'actions' }, actions) : null);
  }
  export function badge(text: Child, kind?: string | null): HTMLSpanElement { return h('span', { class: 'badge ' + (kind || 'idle') }, text); }
  const STATUS_KIND: Record<string, string> = { active: 'good', online: 'good', running: 'good', verified: 'good', valid: 'good', done: 'good', imported: 'good', exported: 'info', created: 'info', standby: 'warn', pending: 'warn', review: 'warn', open: 'warn', warning: 'warn', culled: 'bad', dead: 'bad', rejected: 'bad', offline: 'bad', corrupt: 'bad', disabled: 'idle', sold: 'info', slaughtered: 'idle', cancelled: 'idle', merged: 'purple', distinct: 'good', 'not installed': 'idle', stopped: 'bad', superseded: 'idle', 'n/a': 'idle', passed: 'good', failed: 'bad' };
  export function statusBadge(st: string | null | undefined): HTMLSpanElement { return badge(st ? st.charAt(0).toUpperCase() + st.slice(1) : '–', (st && STATUS_KIND[st]) || 'idle'); }
  export function btn(label: Child, iconName: string | null, onClick: (e: MouseEvent) => unknown, kind?: string | null, attrs?: Attrs | null): HTMLButtonElement {
    return h('button', Object.assign({ class: 'btn ' + (kind || ''), onclick: onClick }, attrs || {}), iconName ? icon(iconName, 16) : null, label);
  }
  export function planned(title: string, phase: string, refs?: string | null, items?: string[] | null): HTMLDivElement {
    return h('div', { class: 'planned' }, icon('clock', 34), h('h2', null, title), h('div', null, `Planned for ${phase}. Not part of this build yet.`),
      refs ? h('div', { class: 'mono', style: { marginTop: '6px' } }, 'SRS: ' + refs) : null, items ? h('ul', null, items.map((i) => h('li', null, i))) : null);
  }
  /** Save data as a file (strings as-is, anything else as pretty JSON). */
  export function download(filename: string, data: unknown, type?: string): void {
    const blob = new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 2)], { type: type || 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: filename });
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  export function csv(filename: string, columns: CsvColumn[], rows: Row[]): void {
    const esc = (v: unknown) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    download(filename, [columns.map((c) => esc(c.label)).join(',')].concat(rows.map((r) => columns.map((c) => esc(c.value ? c.value(r) : r[c.key as string])).join(','))).join('\n'), 'text/csv');
  }

  // ------------------------------------------------------------------ charts
  // Colours are assigned by entity through fixed slots (--s1..--s8), never by rank.
  export function slot(i: number): string { return `var(--s${(i % 8) + 1})`; }
  function legend(series: Series[]): HTMLDivElement | null {
    if (series.length < 2) return null;
    return h('div', { class: 'legend' }, series.map((se) => h('span', null, h('i', { class: 'swatch', style: { background: se.color } }), se.name)));
  }
  interface TipLine { color?: string; text: string }
  function tipLayer(wrap: HTMLElement) {
    const tip = h('div', { class: 'tip hidden' });
    wrap.appendChild(tip);
    return {
      show(x: number, y: number, title: string, lns: TipLine[]) {
        clear(tip); tip.appendChild(h('b', null, title));
        lns.forEach((l) => tip.appendChild(h('div', null, l.color ? h('i', { class: 'swatch', style: { background: l.color } }) : null, l.text)));
        tip.classList.remove('hidden');
        const w = wrap.clientWidth; const tw = tip.offsetWidth;
        tip.style.left = Math.min(Math.max(x + 12, 0), w - tw - 4) + 'px'; tip.style.top = Math.max(y - 10, 0) + 'px';
      },
      hide() { tip.classList.add('hidden'); }
    };
  }
  type ValueFormat = (v: number | null | undefined) => string;
  // Table fallback for every chart (accessibility, exact values).
  function withTable(chartEl: HTMLElement, labels: string[], series: Series[], fmtv: ValueFormat) {
    type TRow = { l: string; v: (number | null)[] };
    const cols: Column<TRow>[] = [{ key: 'l', label: '' }];
    const tbl = h('div', { class: 'hidden' }, table<TRow>(cols.concat(series.map((se, i) => ({ label: se.name, num: true, render: (r: TRow) => fmtv(r.v[i]) }))),
      labels.map((l, j) => ({ l, v: series.map((se) => se.values[j]) }))));
    const toggle = h('button', { class: 'icon-btn view-toggle', title: 'Show data table', onclick: () => { tbl.classList.toggle('hidden'); chartEl.classList.toggle('hidden'); toggle.textContent = tbl.classList.contains('hidden') ? 'Table' : 'Chart'; } }, 'Table');
    return { tbl, toggle };
  }

  // Charts are drawn at the container's real pixel width (text never scales up),
  // and redrawn when the container is resized.
  function responsive(wrap: HTMLElement, build: (width: number) => SVGElement): void {
    let lastW = 0; let svg: SVGElement | null = null;
    const draw = (): void => {
      if (!wrap.isConnected) { requestAnimationFrame(draw); return; }
      const W = Math.max(Math.floor(wrap.clientWidth), 260);
      if (W === lastW || wrap.offsetParent === null) return;
      lastW = W;
      const next = build(W);
      if (svg) wrap.replaceChild(next, svg); else wrap.insertBefore(next, wrap.firstChild);
      svg = next;
    };
    requestAnimationFrame(draw);
    if (window.ResizeObserver) new ResizeObserver(() => draw()).observe(wrap);
  }
  interface Axis { max: number; step: number }
  // Round axis: step of 1/2/2.5/5 x 10^n so ticks read as whole numbers.
  function niceAxis(maxV: number, ticks?: number): Axis {
    const tk = ticks || 4;
    if (!(maxV > 0)) return { max: tk, step: 1 };
    const raw = maxV / tk; const p = Math.pow(10, Math.floor(Math.log10(raw))); const n = raw / p;
    const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 && p >= 10 ? 2.5 : n <= 5 ? 5 : 10) * p; // 2.5 only where it stays a whole number
    return { max: Math.ceil(maxV / step - 1e-9) * step, step };
  }
  function yAxis(svg: SVGElement, y: (v: number) => number, ax: Axis, min: number, L: number, Wr: number, decimals: number): void {
    for (let v = min; v <= ax.max + 1e-9; v += ax.step) {
      svg.appendChild(s('line', { class: 'gridline', x1: L, x2: Wr, y1: y(v), y2: y(v) }));
      svg.appendChild(s('text', { class: 'axis-text', x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, fmt.num(v, decimals)));
    }
  }

  /** Grouped or stacked vertical bars. */
  export function bars(labels: string[], series: Series[], opts?: BarOptions): HTMLDivElement {
    const o = opts || {};
    const H = o.height || 230; const L = 46; const B = 24; const T = 8; const R = 8;
    const fmtv: ValueFormat = o.fmt || ((v) => fmt.num(v));
    const totals = labels.map((_, j) => (o.stacked ? series.reduce((a, se) => a + (se.values[j] || 0), 0) : Math.max.apply(null, series.map((se) => se.values[j] || 0))));
    const ax = niceAxis(Math.max.apply(null, totals.concat([0])));
    const max = ax.max;
    const y = (v: number) => T + (H - T - B) * (1 - v / max);
    const wrap = h('div', { class: 'chart', style: { minHeight: H + 'px' } });
    const tip = tipLayer(wrap);
    responsive(wrap, (W) => {
      const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': o.title || 'bar chart' });
      yAxis(svg, y, ax, 0, L, W - R, ax.step % 1 ? 1 : 0);
      const band = (W - L - R) / Math.max(labels.length, 1);
      const groupW = Math.min(band * 0.62, 56);
      const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor((W - L) / 56))));
      labels.forEach((lab, j) => {
        const x0 = L + band * j + (band - groupW) / 2;
        let acc = 0;
        series.forEach((se, i) => {
          const v = se.values[j] || 0;
          let x: number; let w: number; let top: number; let bottom: number;
          if (o.stacked) { x = x0; w = groupW; bottom = y(acc); acc += v; top = y(acc); } else { w = (groupW - 2 * (series.length - 1)) / series.length; x = x0 + i * (w + 2); top = y(v); bottom = y(0); }
          if (bottom - top > 0.5) {
            const gap = o.stacked && acc - v > 0 ? 2 : 0; // surface gap between stacked segments
            const hgt = Math.max(bottom - top - gap, 1);
            const r = Math.min(4, w / 2, hgt);
            const isTop = !o.stacked || i === series.length - 1 || series.slice(i + 1).every((other) => !((other.values[j] ?? 0) > 0));
            svg.appendChild(s('path', { d: roundTop(x, top, w, hgt, isTop ? r : 0), fill: se.color }));
          }
        });
        if (j % every === 0) svg.appendChild(s('text', { class: 'axis-text', x: L + band * j + band / 2, y: H - 6, 'text-anchor': 'middle' }, lab));
        const hit = s('rect', { class: 'hit', x: L + band * j, y: T, width: band, height: H - T - B });
        hit.addEventListener('mousemove', (e) => { const r = wrap.getBoundingClientRect(); tip.show(e.clientX - r.left, e.clientY - r.top, lab, series.map((se): TipLine => ({ color: se.color, text: `${se.name}: ${fmtv(se.values[j])}` })).concat(o.stacked && series.length > 1 ? [{ text: `Total: ${fmtv(totals[j])}` }] : [])); });
        hit.addEventListener('mouseleave', () => tip.hide());
        svg.appendChild(hit);
      });
      svg.appendChild(s('line', { x1: L, x2: W - R, y1: y(0), y2: y(0), stroke: 'var(--axis)' }));
      return svg;
    });
    return chartFrame(wrap, labels, series, fmtv);
  }
  function roundTop(x: number, y: number, w: number, hgt: number, r: number): string {
    return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
  }

  /** Line chart with crosshair tooltip. */
  export function lines(labels: string[], series: Series[], opts?: LineOptions): HTMLDivElement {
    const o = opts || {};
    const H = o.height || 230; const L = 46; const B = 24; const T = 10; const R = 14;
    const fmtv: ValueFormat = o.fmt || ((v) => fmt.num(v));
    const all: number[] = []; series.forEach((se) => se.values.forEach((v) => { if (v != null) all.push(v); }));
    let min = 0; let ax: Axis;
    if (o.zero === false && all.length) {
      const lo = Math.min.apply(null, all); const hi = Math.max.apply(null, all);
      const st = niceAxis(Math.max(hi - lo, 1)).step;
      min = Math.floor(lo / st) * st;
      ax = { step: st, max: Math.max(Math.ceil(hi / st - 1e-9) * st, min + st) };
    } else ax = niceAxis(Math.max.apply(null, all.concat([0])));
    const max = ax.max;
    const y = (v: number) => T + (H - T - B) * (1 - (v - min) / (max - min || 1));
    const wrap = h('div', { class: 'chart', style: { minHeight: H + 'px' } });
    const tip = tipLayer(wrap);
    responsive(wrap, (W) => {
      const x = (j: number) => L + (labels.length < 2 ? (W - L - R) / 2 : ((W - L - R) * j) / (labels.length - 1));
      const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': o.title || 'line chart' });
      yAxis(svg, y, ax, min, L, W - R, ax.step % 1 ? 1 : 0);
      const step = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor((W - L) / 60))));
      labels.forEach((lab, j) => { if (j % step === 0 || j === labels.length - 1) svg.appendChild(s('text', { class: 'axis-text', x: x(j), y: H - 6, 'text-anchor': 'middle' }, lab)); });
      series.forEach((se) => {
        const pts = se.values.map((v, j): [number, number] | null => (v == null ? null : [x(j), y(v)])).filter((p): p is [number, number] => p !== null);
        if (!pts.length) return;
        if (o.area && series.length === 1) svg.appendChild(s('path', { d: `M${pts[0][0]},${y(min)}L${pts.map((p) => p.join(',')).join('L')}L${pts[pts.length - 1][0]},${y(min)}Z`, fill: se.color, opacity: 0.12 }));
        svg.appendChild(s('path', { d: 'M' + pts.map((p) => p.join(',')).join('L'), fill: 'none', stroke: se.color, 'stroke-width': 2, 'stroke-linejoin': 'round' }));
        if (pts.length <= 24) pts.forEach((p) => svg.appendChild(s('circle', { cx: p[0], cy: p[1], r: 4, fill: se.color, stroke: 'var(--panel)', 'stroke-width': 2 })));
      });
      const xh = s('line', { class: 'xhair', y1: T, y2: H - B, visibility: 'hidden' });
      svg.appendChild(xh);
      const hit = s('rect', { class: 'hit', x: L, y: T, width: W - L - R, height: H - T - B });
      hit.addEventListener('mousemove', (e) => {
        const r = svg.getBoundingClientRect();
        const px = e.clientX - r.left;
        const j = labels.length < 2 ? 0 : Math.max(0, Math.min(labels.length - 1, Math.round(((px - L) / (W - L - R)) * (labels.length - 1))));
        xh.setAttribute('x1', String(x(j))); xh.setAttribute('x2', String(x(j))); xh.setAttribute('visibility', 'visible');
        const wr = wrap.getBoundingClientRect();
        tip.show(e.clientX - wr.left, e.clientY - wr.top, labels[j], series.map((se) => ({ color: se.color, text: `${se.name}: ${fmtv(se.values[j])}` })));
      });
      hit.addEventListener('mouseleave', () => { tip.hide(); xh.setAttribute('visibility', 'hidden'); });
      svg.appendChild(hit);
      return svg;
    });
    return chartFrame(wrap, labels, series, fmtv);
  }
  function chartFrame(wrap: HTMLElement, labels: string[], series: Series[], fmtv: ValueFormat): HTMLDivElement {
    const t = withTable(wrap, labels, series, fmtv);
    return h('div', null, h('div', { style: { display: 'flex', alignItems: 'center' } }, legend(series), h('span', { style: { marginLeft: 'auto' } }, t.toggle)), wrap, t.tbl);
  }

  /** Donut with legend (values + share). `center` defaults to the total. */
  export function donut(data: DonutSlice[], center?: string | number | null, sub?: string): HTMLDivElement {
    const total = data.reduce((a, d) => a + (d.value || 0), 0);
    const svg = s('svg', { viewBox: '0 0 200 200', role: 'img', 'aria-label': `${sub || 'total'} ${total}` });
    const R = 86; const r = 60; const cx = 100; const cy = 100;
    const wrap = h('div', { class: 'chart donut-wrap' });
    const tip = tipLayer(wrap);
    if (!total) svg.appendChild(s('circle', { cx, cy, r: (R + r) / 2, fill: 'none', stroke: 'var(--grid)', 'stroke-width': R - r }));
    let a0 = -Math.PI / 2;
    const nonzero = data.filter((d) => d.value > 0).length;
    data.forEach((d) => {
      if (!(d.value > 0)) return;
      const frac = d.value / total;
      const gap = nonzero > 1 ? 0.012 : 0; // surface gap between segments
      const a1 = a0 + frac * Math.PI * 2;
      const s0 = a0 + gap; const s1 = Math.max(a1 - gap, s0 + 0.001);
      const large = s1 - s0 > Math.PI ? 1 : 0;
      const p = (rad: number, a: number) => `${cx + rad * Math.cos(a)},${cy + rad * Math.sin(a)}`;
      const path = frac >= 0.9999
        ? s('circle', { cx, cy, r: (R + r) / 2, fill: 'none', stroke: d.color, 'stroke-width': R - r })
        : s('path', { d: `M${p(R, s0)}A${R},${R} 0 ${large} 1 ${p(R, s1)}L${p(r, s1)}A${r},${r} 0 ${large} 0 ${p(r, s0)}Z`, fill: d.color });
      path.addEventListener('mousemove', (e) => { const b = wrap.getBoundingClientRect(); tip.show(e.clientX - b.left, e.clientY - b.top, d.label, [{ color: d.color, text: `${fmt.num(d.value)} (${fmt.pct(frac)})` }]); });
      path.addEventListener('mouseleave', () => tip.hide());
      svg.appendChild(path);
      a0 = a1;
    });
    const centerText = center != null ? center : fmt.num(total);
    svg.appendChild(s('text', { class: 'donut-center', x: cx, y: cy + 4, 'text-anchor': 'middle', 'font-size': String(centerText).length > 7 ? 20 : 26 }, centerText));
    svg.appendChild(s('text', { class: 'donut-sub', x: cx, y: cy + 22, 'text-anchor': 'middle' }, sub || 'Total'));
    wrap.insertBefore(svg, wrap.firstChild);
    wrap.appendChild(h('div', { class: 'donut-legend' }, data.map((d) => h('div', null, h('i', { class: 'swatch', style: { background: d.color } }), d.label,
      h('span', { class: 'v' }, `${fmt.num(d.value)}  (${total ? fmt.pct(d.value / total) : '0%'})`)))));
    return wrap;
  }
  /** Ring gauge for a single percentage (0–100). */
  export function gauge(pct: number | null | undefined, label: string, color?: string): HTMLDivElement {
    const v = Math.max(0, Math.min(100, pct || 0)); const R = 44; const C = 2 * Math.PI * R;
    return h('div', { style: { textAlign: 'center' } }, s('svg', { viewBox: '0 0 110 110', width: 110, height: 110, role: 'img', 'aria-label': `${label} ${v}%` },
      s('circle', { cx: 55, cy: 55, r: R, fill: 'none', stroke: 'var(--grid)', 'stroke-width': 9 }),
      s('circle', { cx: 55, cy: 55, r: R, fill: 'none', stroke: color || 'var(--s1)', 'stroke-width': 9, 'stroke-linecap': 'round', 'stroke-dasharray': `${(C * v) / 100} ${C}`, transform: 'rotate(-90 55 55)' }),
      s('text', { x: 55, y: 60, 'text-anchor': 'middle', 'font-size': 20, 'font-weight': 700, fill: 'var(--text)' }, pct == null ? '–' : `${Math.round(v)}%`)),
    h('div', { class: 'muted' }, label));
  }

  // ------------------------------------------------------------------ WebSocket
  function connectWs(): void {
    if (!state.token || state.ws) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(state.token)}&app=${encodeURIComponent(state.cfg!.app)}`);
    state.ws = ws;
    ws.onopen = () => { state.wsOk = true; renderStatus(); };
    ws.onmessage = (e) => {
      let m: { topic: string; data: Row };
      try { m = JSON.parse(e.data); } catch (_) { return; }
      state.subs.concat(state.pageSubs).forEach((sub) => { if (m.topic.indexOf(sub.prefix) === 0) sub.fn(m.data, m.topic); });
    };
    ws.onclose = () => { state.ws = null; state.wsOk = false; renderStatus(); if (state.token) setTimeout(connectWs, 4000); };
    ws.onerror = () => {};
  }
  /** Page-scoped WebSocket subscription by topic prefix: removed automatically on navigation. */
  export function on(prefix: string, fn: (data: Row, topic: string) => void): void { state.pageSubs.push({ prefix, fn }); }

  // ------------------------------------------------------------------ auth screens
  function showLogin(msg?: string): void {
    if (state.ws) { try { state.ws.close(); } catch (_) { /* ignore */ } }
    const cfg = state.cfg!;
    const err = h('div', { class: 'err', role: 'alert' }, msg || '');
    const u = h('input', { type: 'text', name: 'username', autocomplete: 'username', required: true });
    const p = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
    const submit = async (e: Event) => {
      e.preventDefault(); err.textContent = '';
      try {
        const r = await api<{ token: string }>('POST', '/auth/login', { username: u.value.trim(), password: p.value });
        setToken(r.token);
        await start();
      } catch (x) { err.textContent = (x as Error).message; }
    };
    clear(document.body);
    document.body.appendChild(h('div', { class: 'login-wrap' }, h('form', { class: 'login', onsubmit: submit },
      h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '14px' } }, h('span', { style: { color: 'var(--accent)' } }, icon(cfg.icon || 'cow', 36)),
        h('div', null, h('h1', null, `Livestock IIMS — ${cfg.system}`), h('div', { class: 'muted' }, cfg.subtitle))),
      h('div', { class: 'field' }, h('label', null, 'Username'), u),
      h('div', { class: 'field' }, h('label', null, 'Password'), p), err,
      h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'),
      h('p', { class: 'muted', style: { fontSize: '12px', marginBottom: 0 } }, 'Local server, LAN only. First start: see data/INITIAL_ADMIN_PASSWORD.txt on the server.'))));
    setTimeout(() => u.focus(), 30);
  }

  let pwModalOpen = false;
  function changePassword(forced: boolean): (() => void) | undefined {
    if (pwModalOpen) return undefined;
    pwModalOpen = true;
    const close = formModal({
      title: forced ? 'Set a new password to continue' : 'Change password', icon: 'key', locked: forced,
      intro: 'At least 10 characters with upper-case, lower-case, a digit and a symbol.',
      fields: [{ name: 'current_password', label: 'Current password', type: 'password', required: true, full: true, autocomplete: 'current-password' },
        { name: 'new_password', label: 'New password', type: 'password', required: true, autocomplete: 'new-password' },
        { name: 'confirm', label: 'Repeat new password', type: 'password', required: true, autocomplete: 'new-password' }],
      submitLabel: 'Change password',
      onSubmit: async (v) => {
        if (v.new_password !== v.confirm) throw new Error('The new passwords do not match');
        await api('POST', '/auth/change-password', v);
        setToken(null);
        showLogin('Password changed. Please sign in with your new password.');
      }
    });
    // Reset the guard whichever way the dialog closes.
    const back = document.querySelector('.modal-back:last-of-type');
    const obs = new MutationObserver(() => { if (!document.body.contains(back)) { pwModalOpen = false; obs.disconnect(); } });
    obs.observe(document.body, { childList: true, subtree: true });
    return close;
  }

  async function logout(): Promise<void> { try { await api('POST', '/auth/logout', {}); } catch (_) { /* ignore */ } setToken(null); showLogin('Signed out.'); }

  // ------------------------------------------------------------------ shell
  let statusEl: HTMLSpanElement | null = null;
  function renderStatus(): void {
    if (!statusEl) return;
    clear(statusEl);
    statusEl.appendChild(h('span', { class: 'dot ' + (state.wsOk ? 'good' : 'bad') }));
    statusEl.appendChild(document.createTextNode(state.wsOk ? `${state.cfg!.system} Online` : 'Reconnecting…'));
  }

  const SYSTEMS: { id: string; label: string; module?: string }[] = [{ id: 'erp', label: 'ERP — Enterprise Resource Planning' }, { id: 'mes', label: 'MES — Manufacturing Execution' }, { id: 'cps', label: 'CPS — Cyber-Physical System' }, { id: 'server', label: 'Server Console', module: 'system' }];

  const isPage = (n: NavEntry): n is NavPage => 'id' in n;

  function shell(): void {
    const cfg = state.cfg!;
    const user = state.user!;
    const nav = h('nav', { class: 'nav', 'aria-label': 'Main' });
    cfg.nav.forEach((n) => {
      if (!isPage(n)) { nav.appendChild(h('div', { class: 'nav-sep' }, n.sep)); return; }
      nav.appendChild(h('a', { href: '#/' + n.id, 'data-id': n.id }, icon(n.icon), n.label, n.tag ? h('span', { class: 'tag' }, n.tag) : null));
    });
    const clock = h('span', { class: 'pill' }, icon('clock', 15), h('span', null, fmt.dt(new Date())));
    setInterval(() => { clock.lastChild!.textContent = fmt.dt(new Date()); }, 1000);
    statusEl = h('span', { class: 'pill' });
    renderStatus();
    const list = h('div', { class: 'menu-list hidden' },
      h('div', { style: { padding: '6px 10px' } }, h('b', null, user.full_name), h('div', { class: 'muted', style: { fontSize: '12px' } }, `${user.username} · ${user.role}`)),
      h('div', { class: 'sep' }),
      SYSTEMS.filter((x) => x.id !== cfg.app && can(x.module || x.id, 'read')).map((x) => h('a', { href: `/${x.id}/` }, 'Open ' + x.label)),
      h('div', { class: 'sep' }),
      h('button', { onclick: () => changePassword(false) }, 'Change password'),
      h('button', { onclick: logout }, 'Sign out'));
    const menuBtn = h('button', { class: 'menu-btn', 'aria-haspopup': 'true', onclick: (e: MouseEvent) => { e.stopPropagation(); list.classList.toggle('hidden'); } }, icon('user', 20), user.username, '▾');
    document.addEventListener('click', () => list.classList.add('hidden'));
    const pageTitle = h('span', { class: 'top-page' });
    const main = h('main', { class: 'main', id: 'main' });
    clear(document.body);
    document.body.appendChild(h('div', { class: 'app' },
      h('aside', { class: 'side' },
        h('div', { class: 'brand' }, h('div', { class: 'brand-logo' }, icon('cow', 24)), h('div', null, h('div', { class: 'brand-name' }, 'Livestock IIMS'), h('div', { class: 'brand-sub' }, cfg.brandSub || 'Integrated Information & Management System'))),
        nav, h('div', { class: 'side-foot' }, `IIMS ${cfg.system} · Phase 1–2 build`)),
      h('header', { class: 'top' }, h('span', { class: 'top-sys' }, cfg.system), h('span', { class: 'top-div' }), pageTitle,
        h('div', { class: 'top-right' }, statusEl, clock, h('div', { class: 'menu' }, menuBtn, list))),
      main));
    state.nav = nav; state.main = main; state.pageTitle = pageTitle;
  }

  async function route(): Promise<void> {
    const cfg = state.cfg!;
    const hash = location.hash.replace(/^#\/?/, '');
    const parts = hash.split('/');
    const pages = cfg.nav.filter(isPage);
    const page = (pages.find((n) => n.id === parts[0]) || pages.find((n) => n.id))!;
    if (state.cleanup) { try { state.cleanup(); } catch (_) { /* ignore */ } state.cleanup = null; }
    state.pageSubs = [];
    state.nav!.querySelectorAll('a').forEach((a) => a.classList.toggle('active', a.getAttribute('data-id') === page.id));
    state.pageTitle!.textContent = page.label;
    document.title = `${page.label} · IIMS ${cfg.system}`;
    const main = clear(state.main!);
    main.scrollTop = 0;
    try {
      const c = await page.render(main, parts.slice(1).map(decodeURIComponent));
      if (typeof c === 'function') state.cleanup = c;
    } catch (e) {
      const m = (e as Error).message;
      if (m !== 'Not signed in' && m !== 'Password change required') main.appendChild(panel('Could not load this page', 'alert', h('p', { class: 'err' }, m)));
    }
  }
  /** Re-render the current page (after a save). */
  export function refresh(): Promise<void> { return route(); }
  /** Navigate to a hash path (re-renders when already there). */
  export function go(path: string): void { if (location.hash === '#/' + path) route(); else location.hash = '#/' + path; }

  async function start(): Promise<void> {
    const me = await api<{ user: User; permissions: Record<string, Permission> }>('GET', '/auth/me');
    state.user = me.user; state.perms = me.permissions;
    const cfg = state.cfg!;
    if (state.user.must_change_password) { clear(document.body); document.body.appendChild(h('div', { class: 'login-wrap' })); changePassword(true); return; }
    if (!can(cfg.module || cfg.app, 'read')) {
      clear(document.body);
      document.body.appendChild(h('div', { class: 'login-wrap' }, h('div', { class: 'login' }, h('h1', null, 'No access'),
        h('p', null, `Your role (${state.user.role}) cannot open the ${cfg.system}.`), h('a', { href: '/' }, 'Back to portal'), ' · ', h('a', { href: '#', onclick: (e: MouseEvent) => { e.preventDefault(); logout(); } }, 'Sign out'))));
      return;
    }
    shell();
    window.removeEventListener('hashchange', route);
    window.addEventListener('hashchange', route);
    connectWs();
    await route();
  }

  /** Start an application: sign-in screen or shell + router. */
  export function boot(cfg: AppConfig): void {
    state.cfg = cfg;
    document.body.className = 'theme-' + cfg.theme;
    if (!state.token) { showLogin(); return; }
    start().catch((e: Error) => { if (e.message !== 'Not signed in' && e.message !== 'Password change required') showLogin(e.message); });
  }
}
