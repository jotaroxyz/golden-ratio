import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { start } from "../flex/web/client/main.js";
import { DEFAULT_CONFIG } from "../flex/config.ts";
import { buildPanelState, type PanelState } from "../flex/panel-state.ts";
import { emptyTotals } from "../session.ts";

const asset = (name: string) => fileURLToPath(new URL(`../flex/web/${name}`, import.meta.url));
const markup = readFileSync(asset("page.html"), "utf8");
export const styles = readFileSync(asset("styles.css"), "utf8");
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

export type EventFields = { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; target?: Element; preventDefault?: () => void };
class Target {
	private listeners = new Map<string, ((event: EventFields) => void)[]>();
	addEventListener(name: string, listener: (event: EventFields) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]); }
	emit(name: string, event: EventFields = {}) { for (const listener of this.listeners.get(name) ?? []) listener(event); }
}

const collection = (...nodes: Element[]) => Object.assign(nodes, { item: (index: number) => nodes[index] ?? null });

type ElementMode = { missing?: string | null; focusEvents?: boolean };

// only the DOM APIs exercised by the assembled dashboard; no layout or CSS animation emulation.
export class Element extends Target {
	parentElement: Element | null = null;
	ownerDocument: { activeElement: Element | null } | null = null;
	children = collection();
	attributes: Record<string, string> = {};
	dataset: Record<string, string> = {};
	className = "";
	id = "";
	type = "";
	value = "";
	checked = false;
	disabled = false;
	hidden = false;
	inert = false;
	title = "";
	colSpan = 1;
	width = 0;
	height = 0;
	href = "";
	download = "";
	selectionStart = 0;
	selectionEnd = 0;
	clientWidth = 600;
	reflows = 0;
	writes: { value: string; ready: boolean }[] = [];
	private text = "";
	style = new Proxy<Record<string, string>>({}, { set: (style, key, value: unknown) => {
		assert.equal(typeof key, "string"); assert.equal(typeof value, "string");
		if (typeof key !== "string" || typeof value !== "string") return false;
		style[key] = value;
		if (key === "transform") this.writes.push({ value, ready: this.transitionRoot?.classList.contains("ready") ?? false });
		return true;
	} });
	constructor(readonly tagName: string, private readonly mode: ElementMode = {}) { super(); }
	classList = {
		contains: (name: string) => this.className.split(/\s+/).includes(name),
		add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
		remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(" "); },
		toggle: (name: string, force?: boolean) => { const next = force ?? !this.classList.contains(name); if (next) this.classList.add(name); else this.classList.remove(name); return next; },
	};
	private get transitionRoot(): Element | null { return this.id === "chart" || this.id === "rhythm-wrap" || this.classList.contains("ledger-table") ? this : this.parentElement?.transitionRoot ?? null; }
	get offsetWidth() { this.reflows++; return 600; }
	get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
	set textContent(value: string | number) { this.replaceChildren(); this.text = String(value); }
	append(...nodes: Element[]) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); } }
	replaceChildren(...nodes: Element[]) { for (const child of this.children) child.parentElement = null; this.children = collection(); this.text = ""; this.append(...nodes); }
	remove() { if (this.parentElement) this.parentElement.children = collection(...this.parentElement.children.filter((child) => child !== this)); this.parentElement = null; }
	setAttribute(name: string, value: string) { this.attributes[name] = value; if (name === "class") this.className = value; if (name.startsWith("data-")) this.dataset[this.dataKey(name)] = value; }
	removeAttribute(name: string) { delete this.attributes[name]; if (name === "class") this.className = ""; if (name.startsWith("data-")) delete this.dataset[this.dataKey(name)]; }
	getAttribute(name: string): string | null | undefined {
		const value = name.startsWith("data-") ? this.dataset[this.dataKey(name)] : this.attributes[name];
		return value === undefined ? this.mode.missing : value;
	}
	private dataKey(name: string) { return name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()); }
	matches(selector: string): boolean {
		const attributes = /\[([\w-]+)(?:="([^"]*)")?\]/g;
		const attributesMatch = [...selector.matchAll(attributes)].every(([, name, value]) => {
			assert.ok(name);
			const actual = this.getAttribute(name);
			return value === undefined ? actual !== undefined && actual !== null : actual === value;
		});
		const simple = selector.replace(attributes, "");
		const tag = /^[\w-]+/.exec(simple)?.[0];
		return attributesMatch && (!tag || this.tagName === tag.toUpperCase()) && [...simple.matchAll(/\.([\w-]+)/g)].every((match) => this.classList.contains(match[1] ?? "")) && (!simple.includes(":checked") || this.checked);
	}
	querySelectorAll(selector: string): Element[] {
		if (selector.startsWith(":scope > ")) return this.children.filter((child) => child.matches(selector.slice(9)));
		return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
	}
	querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
	closest(selector: string): Element | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
	contains(node: Element): boolean { return node === this || this.children.some((child) => child.contains(node)); }
	getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 600, height: 20 }; }
	focus() {
		if (!this.mode.focusEvents) { if (this.ownerDocument) this.ownerDocument.activeElement = this; return; }
		const previous = this.ownerDocument?.activeElement;
		if (previous && previous !== this) previous.blur();
		if (this.ownerDocument) this.ownerDocument.activeElement = this;
		this.emit("focus", { target: this });
	}
	blur() {
		if (!this.mode.focusEvents) return;
		const active = this.ownerDocument?.activeElement === this;
		if (active && this.ownerDocument) this.ownerDocument.activeElement = null;
		if (active) this.emit("blur", { target: this });
	}
	click() { if (!this.disabled) this.emit("click", { target: this }); }
}

export function snapshot(totals = [0, 100, 200]): PanelState {
	const allDays = totals.map((total, index) => ({
		...emptyTotals(), date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
		total, input: total, cost: total / 100, messages: total > 0 ? 1 : 0,
	}));
	const total = totals.reduce((sum, value) => sum + value, 0);
	const all = { ...emptyTotals(), total, input: total, cost: total / 100, messages: totals.filter(Boolean).length };
	const models = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`model-${index}`, { total: 120 - index * 10, cost: index + 0.5, messages: index + 1 }]));
	return buildPanelState({
		config: structuredClone(DEFAULT_CONFIG),
		stats: {
			allTime: all, month: all, week: all, today: all, models,
			projects: { alpha: { label: "alpha", total: 180, cost: 1.8, messages: 2, sessions: 3 } },
			recentDays: allDays.slice(-30), allDays, yearDays: allDays.slice(-365), sessions: 3, updatedAt: 1,
		},
		processes: [], local: true, presenceState: "off", startOfSession: 1,
		configPath: "config.json", cachePath: "usage.json", sessionDirs: [],
	});
}

export type BrowserOptions = { storage?: Map<string, string>; hash?: string; hidden?: boolean };
function createBrowser(reduce: boolean, options: BrowserOptions, mode: { missing: string | null | undefined; focusEvents: boolean; linkCreated: boolean }) {
	const elements = new Map<string, Element>();
	const nodeMode: ElementMode = { missing: mode.missing, focusEvents: mode.focusEvents };
	const root = new Element("BODY", nodeMode);
	const stack = [root];
	for (const match of markup.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gi)) {
		const [, closing, tag, attrs] = match;
		assert.ok(tag && attrs !== undefined);
		if (closing) { if (stack.length > 1) stack.pop(); continue; }
		const node = new Element(tag.toUpperCase(), nodeMode);
		for (const attr of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
			const [, key, value = ""] = attr; assert.ok(key);
			node.setAttribute(key, value);
			if (["id", "type", "value"].includes(key)) Object.assign(node, { [key]: value });
			if (["hidden", "disabled", "checked"].includes(key)) Object.assign(node, { [key]: true });
		}
		const parent = stack.at(-1); assert.ok(parent); parent.append(node);
		if (node.id) elements.set(node.id, node);
		if (!attrs.endsWith("/") && !["input", "meta", "hr", "br", "link"].includes(tag)) stack.push(node);
	}
	const element = (id: string) => { const node = elements.get(id); assert.ok(node, `missing #${id}`); return node; };
	const document = Object.assign(new Target(), {
		body: root, hidden: options.hidden ?? false, documentElement: root, activeElement: /** @type {Element | null} */ (root),
		getElementById: element,
		createElement: (tag: string) => { const node = new Element(tag.toUpperCase(), nodeMode); if (mode.linkCreated) node.ownerDocument = document; return node; },
		createElementNS: (_namespace: string, tag: string) => { const node = new Element(tag.toUpperCase(), nodeMode); if (mode.linkCreated) node.ownerDocument = document; return node; },
		querySelector: (selector: string) => root.querySelector(selector),
		querySelectorAll: (selector: string) => root.querySelectorAll(selector),
	});
	const linkOwner = (node: Element) => { node.ownerDocument = document; for (const childNode of node.children) linkOwner(childNode); };
	linkOwner(root);
	const sessionValues = options.storage ?? new Map<string, string>();
	const sessionStorage = {
		getItem: (key: string) => sessionValues.get(key) ?? null,
		setItem: (key: string, value: string) => { sessionValues.set(key, value); },
		removeItem: (key: string) => { sessionValues.delete(key); },
		clear: () => { sessionValues.clear(); },
	};
	const media = { matches: reduce };
	const location = { hash: options.hash ?? "#token=test&keep=1", search: "", pathname: "/" };
	const replaced: string[] = [];
	const window = Object.assign(new Target(), { matchMedia: () => media, sessionStorage });
	type Reply = { ok: boolean; status: number; json(): Promise<unknown> };
	type FetchInit = { method?: string; body?: string; headers?: Record<string, string> };
	const pending: ((reply: Reply) => void)[] = [];
	const requests: { path: string; method: string; body: unknown; headers: Record<string, string> }[] = [];
	const frames = new Map<number, (now: number) => void>();
	const timers = new Map<number, () => void>();
	const intervals: (() => void)[] = [];
	let nextId = 0;
	const downloads: Blob[] = [];
	const clipboard: Record<string, Blob>[] = [];
	const cardText: string[] = [];
	class BrowserURL extends URL {
		static override createObjectURL(blob: Blob) { downloads.push(blob); return "blob:card"; }
		static override revokeObjectURL() {}
	}
	class ClipboardItem { constructor(readonly data: Record<string, Blob>) {} }
	const canvas = element("card-canvas");
	Object.assign(canvas, { getContext: () => ({ scale() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, roundRect() {}, fill() {}, fillText(text: string) { cardText.push(text); }, measureText(text: string) { return { width: text.length * 8 }; } }), toBlob: (callback: (blob: Blob) => void) => callback(new Blob(["fixture"], { type: "image/png" })) });
	const context = {
		document, window, location, HTMLElement: Element, history: { replaceState(_state: unknown, _unused: string, url: string) { replaced.push(url); const next = new URL(url, "http://127.0.0.1"); location.pathname = next.pathname; location.search = next.search; location.hash = next.hash; } },
		URL: BrowserURL, URLSearchParams, Blob, ClipboardItem, navigator: { clipboard: { write(items: ClipboardItem[]) { clipboard.push(...items.map((item) => item.data)); return Promise.resolve(); } } },
		getComputedStyle: () => ({ getPropertyValue: () => "" }), localStorage: { getItem: () => null, setItem() {} }, sessionStorage, performance: { now: () => 0 },
		requestAnimationFrame: (callback: (now: number) => void) => { const id = ++nextId; frames.set(id, callback); return id; }, cancelAnimationFrame: (id: number) => { frames.delete(id); },
		setTimeout: (callback: () => void) => { const id = ++nextId; timers.set(id, callback); return id; }, clearTimeout: (id: number) => { timers.delete(id); }, setInterval: (callback: () => void) => { intervals.push(callback); return ++nextId; },
		fetch: (path: string, init?: FetchInit) => { const body: unknown = init?.body ? JSON.parse(init.body) : undefined; requests.push({ path, method: init?.method ?? "GET", body, headers: init?.headers ?? {} }); return new Promise<Reply>((resolve) => { pending.push(resolve); }); },
	};
	start(context as unknown as Parameters<typeof start>[0]);
	const answer = async (body: unknown, index = 0) => { const resolve = pending.splice(index, 1)[0]; assert.ok(resolve, "no pending request"); resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }); await flush(); };
	return {
		element, media, window, document, location, replaced, requests, downloads, clipboard, cardText, timers, intervals, answer, sessionStorage, sessionValues,
		async reply(body: unknown, index = 0) { await answer(body, index); assert.notEqual(element("save-status").className, "save-status bad", element("save-status").textContent); },
		frames() { const batch = [...frames.values()]; frames.clear(); for (const callback of batch) callback(300); },
		choose(name: string, value: string) { const radio = root.querySelector(`input[name="${name}"][value="${value}"]`); assert.ok(radio); for (const other of root.querySelectorAll(`input[name="${name}"]`)) other.checked = other === radio; radio.emit("change"); },
		period(value: string) { const button = element("periods").querySelector(`[data-period="${value}"]`); assert.ok(button); button.click(); },
	};
}

export function browser(reduce = false, options: BrowserOptions = {}) {
	return createBrowser(reduce, options, { missing: undefined, focusEvents: false, linkCreated: false });
}

export function accessibleBrowser(reduce = false) {
	return createBrowser(reduce, {}, { missing: null, focusEvents: true, linkCreated: true });
}

export const child = (parent: Element, selector: string) => { const node = parent.querySelector(selector); assert.ok(node, `missing ${selector}`); return node; };
export const at = (parent: Element, index: number) => { const node = parent.children[index]; assert.ok(node); return node; };
export const press = (node: Element, key: string) => node.emit("keydown", { key, target: node, preventDefault() {} });
