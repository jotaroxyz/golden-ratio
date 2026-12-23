import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { start } from "./client/main.js";
import { DEFAULT_CONFIG } from "../config.ts";
import { buildPanelState, type PanelState } from "../panel-state.ts";
import { emptyTotals } from "../../session.ts";

const markup = readFileSync(fileURLToPath(new URL("./page.html", import.meta.url)), "utf8");
const styles = readFileSync(fileURLToPath(new URL("./styles.css", import.meta.url)), "utf8");
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type EventFields = { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; target?: Element; preventDefault?: () => void };
class Target {
	private listeners = new Map<string, ((event: EventFields) => void)[]>();
	addEventListener(name: string, listener: (event: EventFields) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]); }
	emit(name: string, event: EventFields = {}) { for (const listener of this.listeners.get(name) ?? []) listener(event); }
}

const collection = (...nodes: Element[]) => Object.assign(nodes, { item: (index: number) => nodes[index] ?? null });

// Minimal DOM used by the assembled dashboard; focus/blur emit real events so chart key handling can be exercised.
class Element extends Target {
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
	constructor(readonly tagName: string) { super(); }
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
	getAttribute(name: string) {
		const value = name.startsWith("data-") ? this.dataset[this.dataKey(name)] : this.attributes[name];
		return value === undefined ? null : value;
	}
	private dataKey(name: string) { return name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()); }
	matches(selector: string): boolean {
		const attributes = /\[([\w-]+)(?:="([^"]*)")?\]/g;
		const attributesMatch = [...selector.matchAll(attributes)].every(([, name, value]) => {
			assert.ok(name);
			const actual = this.getAttribute(name);
			return value === undefined ? actual !== null : actual === value;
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
		const previous = this.ownerDocument?.activeElement;
		if (previous && previous !== this) previous.blur();
		if (this.ownerDocument) this.ownerDocument.activeElement = this;
		this.emit("focus", { target: this });
	}
	blur() {
		const active = this.ownerDocument?.activeElement === this;
		if (active && this.ownerDocument) this.ownerDocument.activeElement = null;
		if (active) this.emit("blur", { target: this });
	}
	click() { if (!this.disabled) this.emit("click", { target: this }); }
}

function snapshot(totals = [0, 100, 200]): PanelState {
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

function browser(reduce = false) {
	const elements = new Map<string, Element>();
	const root = new Element("BODY");
	const stack = [root];
	for (const match of markup.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gi)) {
		const [, closing, tag, attrs] = match;
		assert.ok(tag && attrs !== undefined);
		if (closing) { if (stack.length > 1) stack.pop(); continue; }
		const node = new Element(tag.toUpperCase());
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
		body: root, hidden: false, documentElement: root, activeElement: /** @type {Element | null} */ (root),
		getElementById: element,
		createElement: (tag: string) => { const node = new Element(tag.toUpperCase()); node.ownerDocument = document; return node; },
		createElementNS: (_namespace: string, tag: string) => { const node = new Element(tag.toUpperCase()); node.ownerDocument = document; return node; },
		querySelector: (selector: string) => root.querySelector(selector),
		querySelectorAll: (selector: string) => root.querySelectorAll(selector),
	});
	const linkOwner = (node: Element) => { node.ownerDocument = document; for (const childNode of node.children) linkOwner(childNode); };
	linkOwner(root);
	const sessionValues = new Map<string, string>();
	const sessionStorage = {
		getItem: (key: string) => sessionValues.get(key) ?? null,
		setItem: (key: string, value: string) => { sessionValues.set(key, value); },
		removeItem: (key: string) => { sessionValues.delete(key); },
		clear: () => { sessionValues.clear(); },
	};
	const media = { matches: reduce };
	const location = { hash: "#token=test&keep=1", search: "", pathname: "/" };
	const window = Object.assign(new Target(), { matchMedia: () => media, sessionStorage });
	type Reply = { ok: boolean; status: number; json(): Promise<unknown> };
	type FetchInit = { method?: string; body?: string; headers?: Record<string, string> };
	const pending: ((reply: Reply) => void)[] = [];
	const requests: { path: string; method: string; body: unknown; headers: Record<string, string> }[] = [];
	const frames = new Map<number, (now: number) => void>();
	const timers = new Map<number, () => void>();
	let nextId = 0;
	const cardText: string[] = [];
	class BrowserURL extends URL {
		static override createObjectURL() { return "blob:card"; }
		static override revokeObjectURL() {}
	}
	class ClipboardItem { constructor(readonly data: Record<string, Blob>) {} }
	const canvas = element("card-canvas");
	Object.assign(canvas, { getContext: () => ({ scale() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, roundRect() {}, fill() {}, fillText(text: string) { cardText.push(text); }, measureText(text: string) { return { width: text.length * 8 }; } }), toBlob: (callback: (blob: Blob) => void) => callback(new Blob(["fixture"], { type: "image/png" })) });
	const context = {
		document, window, location, HTMLElement: Element,
		history: { replaceState(_state: unknown, _unused: string, url: string) { const next = new URL(url, "http://127.0.0.1"); location.pathname = next.pathname; location.search = next.search; location.hash = next.hash; } },
		URL: BrowserURL, URLSearchParams, Blob, ClipboardItem, navigator: { clipboard: { write() { return Promise.resolve(); } } },
		getComputedStyle: () => ({ getPropertyValue: () => "" }), localStorage: { getItem: () => null, setItem() {} }, sessionStorage, performance: { now: () => 0 },
		requestAnimationFrame: (callback: (now: number) => void) => { const id = ++nextId; frames.set(id, callback); return id; }, cancelAnimationFrame: (id: number) => frames.delete(id),
		setTimeout: (callback: () => void) => { const id = ++nextId; timers.set(id, callback); return id; }, clearTimeout: (id: number) => timers.delete(id), setInterval: () => ++nextId,
		fetch: (path: string, init?: FetchInit) => { const body: unknown = init?.body ? JSON.parse(init.body) : undefined; requests.push({ path, method: init?.method ?? "GET", body, headers: init?.headers ?? {} }); return new Promise<Reply>((resolve) => pending.push(resolve)); },
	};
	start(context as any);
	const answer = async (body: unknown, index = 0) => { const resolve = pending.splice(index, 1)[0]; assert.ok(resolve, "no pending request"); resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }); await flush(); };
	return {
		element, document, requests,
		async reply(body: unknown, index = 0) { await answer(body, index); assert.notEqual(element("save-status").className, "save-status bad", element("save-status").textContent); },
		choose(name: string, value: string) { const radio = root.querySelector(`input[name="${name}"][value="${value}"]`); assert.ok(radio); for (const other of root.querySelectorAll(`input[name="${name}"]`)) other.checked = other === radio; radio.emit("change"); },
	};
}
const child = (parent: Element, selector: string) => { const node = parent.querySelector(selector); assert.ok(node, `missing ${selector}`); return node; };
const press = (node: Element, key: string) => node.emit("keydown", { key, target: node, preventDefault() {} });

test("chart readout is a polite live region and chart containers expose group semantics", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const readout = ui.element("chart-readout");
	assert.equal(readout.getAttribute("aria-live"), "polite");
	assert.equal(readout.getAttribute("aria-atomic"), "true");
	assert.equal(ui.element("chart").getAttribute("role"), "group");
	assert.equal(ui.element("chart-wrap").getAttribute("role"), "group");
	assert.equal(ui.element("heatmap-wrap").getAttribute("role"), "group");
	assert.equal(ui.element("rhythm-wrap").getAttribute("role"), "group");
	assert.match(styles, /\.chart-bars \.bar:focus-visible/);
	assert.match(styles, /\.svg-hit:focus-visible/);
	assert.match(styles, /\.hm-sq:not\(\.empty\):focus-visible/);
	assert.match(styles, /\.rh-bar:focus-visible/);
	assert.match(styles, /\.rd-row:focus-visible/);
	assert.doesNotMatch(styles, /outline\s*:\s*(none|0)\b/);
});

test("bar days use roving tabindex with matching labels, readout focus/blur, keyboard navigation, and refresh cleanly", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const chart = ui.element("chart");
	const bars = chart.querySelectorAll(".bar");
	assert.equal(bars.length, 3);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.equal(bars.filter((bar) => bar.getAttribute("tabindex") === "0").length, 1);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("aria-hidden")), [null, null, null]);
	for (const bar of bars) assert.equal(bar.getAttribute("role"), "img");
	const [first, middle, last] = bars;
	assert.ok(first && middle && last);
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 0 tokens · $0");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 200 tokens · $2.00");
	first.focus();
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "ArrowRight");
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 tokens · $1.00 · 1 turn");
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["-1", "0", "-1"]);
	press(middle, "End");
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowLeft");
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 50 tokens · $0.50");
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.focus();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 50 tokens · $0.50 · 1 turn");
});

test("cumulative points use roving tabindex, per-point labels, focus/blur, and arrow/home/end navigation", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "cumulative");
	const hits = ui.element("chart").querySelectorAll(".svg-hit");
	assert.equal(hits.length, 3);
	for (const hit of hits) {
		assert.equal(hit.getAttribute("role"), "img");
		assert.notEqual(hit.getAttribute("tabindex"), undefined);
	}
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.deepEqual(hits.map((hit) => hit.getAttribute("aria-label")), [
		"2026-01-01 · 0 cumulative (+0)",
		"2026-01-02 · 100 cumulative (+100)",
		"2026-01-03 · 300 cumulative (+200)",
	]);
	const [first, middle, last] = hits;
	assert.ok(first && middle && last);
	middle.focus();
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 cumulative (+100)");
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["-1", "0", "-1"]);
	middle.emit("keydown", { key: "ArrowRight", target: middle, preventDefault() {} });
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 300 cumulative (+200)");
	last.emit("keydown", { key: "Home", target: last, preventDefault() {} });
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 cumulative (+0)");
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.emit("keydown", { key: "End", target: first, preventDefault() {} });
	assert.equal(ui.document.activeElement, last);
	last.emit("keydown", { key: "ArrowLeft", target: last, preventDefault() {} });
	assert.equal(ui.document.activeElement, middle);
	middle.emit("keydown", { key: "ArrowLeft", target: middle, preventDefault() {} });
	assert.equal(ui.document.activeElement, first);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 300 cumulative (+200)");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 50 cumulative (+50)");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 150 cumulative (+100)");
});

test("heatmap days use roving tabindex and keyboard navigation while empty filler cells stay hidden and unlisted", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "heatmap");
	const wrap = ui.element("heatmap-wrap");
	const squares = wrap.querySelectorAll(".hm-sq");
	const empties = squares.filter((square) => square.classList.contains("empty"));
	const days = squares.filter((square) => !square.classList.contains("empty"));
	assert.equal(days.length, 3);
	assert.ok(empties.length > 0);
	for (const empty of empties) {
		assert.equal(empty.getAttribute("aria-hidden"), "true");
		assert.equal(empty.getAttribute("tabindex"), null);
		assert.equal(empty.getAttribute("role"), null);
	}
	for (const day of days) {
		assert.equal(day.getAttribute("role"), "img");
		assert.equal(day.getAttribute("aria-hidden"), null);
	}
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	const [first, middle, last] = days;
	assert.ok(first && middle && last);
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 0 tokens · $0 · 0 messages");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 200 tokens · $2.00 · 1 message");
	first.focus();
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "ArrowDown");
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 tokens · $1.00 · 1 turn");
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["-1", "0", "-1"]);
	press(middle, "ArrowDown");
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	press(last, "ArrowUp");
	assert.equal(ui.document.activeElement, middle);
	press(middle, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "End");
	assert.equal(ui.document.activeElement, last);
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.deepEqual(days.map((day) => day.getAttribute("aria-label")), [
		"2026-01-01 · 50 tokens · $0.50 · 1 message",
		"2026-01-02 · 0 tokens · $0 · 0 messages",
		"2026-01-03 · 100 tokens · $1.00 · 1 message",
	]);
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["0", "-1", "-1"]);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	for (const empty of empties) assert.equal(empty.getAttribute("tabindex"), null);
});

test("heatmap arrow keys move across week columns and respect empty grid slots", async () => {
	const ui = browser();
	await ui.reply(snapshot(Array.from({ length: 10 }, (_, index) => index * 10)));
	ui.choose("chartType", "heatmap");
	const wrap = ui.element("heatmap-wrap");
	const squares = wrap.querySelectorAll(".hm-sq");
	const empties = squares.filter((square) => square.classList.contains("empty"));
	const days = squares.filter((square) => !square.classList.contains("empty"));
	assert.equal(days.length, 10);
	assert.ok(empties.length > 0);
	for (const empty of empties) assert.equal(empty.getAttribute("tabindex"), null);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	const [first, second, third] = days;
	const last = days[9];
	assert.ok(first && second && third && last);
	last.focus();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-10 · 90 tokens · $0.90 · 1 turn");
	press(last, "ArrowLeft");
	assert.equal(ui.document.activeElement, third);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 20 tokens · $0.20 · 1 turn");
	press(third, "ArrowRight");
	assert.equal(ui.document.activeElement, last);
	press(last, "ArrowUp");
	assert.equal(ui.document.activeElement, days[8]);
	press(days[8] ?? first, "ArrowDown");
	assert.equal(ui.document.activeElement, last);
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowDown");
	assert.equal(ui.document.activeElement, second);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
});

test("rhythm bars and weekday rows use roving tabindex with keyboard navigation, labels, and in-place refresh", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "rhythm");
	const wrap = ui.element("rhythm-wrap");
	const bars = wrap.querySelectorAll(".rh-bar");
	const rows = wrap.querySelectorAll(".rd-row");
	assert.equal(bars.length, 24);
	assert.equal(rows.length, 7);
	const updated = snapshot();
	updated.stats.rhythm = { hours: Array.from({ length: 24 }, (_, h) => h === 3 ? 100 : 0), weekdays: [0, 200, 0, 0, 0, 0, 0] };
	ui.element("reload").click();
	await ui.reply(updated);
	for (const item of [...bars, ...rows]) {
		assert.equal(item.getAttribute("role"), "img");
		assert.ok(item.getAttribute("aria-label"));
		assert.ok(item.getAttribute("tabindex") === "0" || item.getAttribute("tabindex") === "-1");
	}
	const tabbable = (items: Element[]) => items.filter((item) => item.getAttribute("tabindex") === "0");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [3]);
	assert.deepEqual(tabbable(rows).map((row) => rows.indexOf(row)), [0]);
	const hour = bars[3];
	const row = rows[0];
	assert.ok(hour && row);
	assert.equal(hour.getAttribute("aria-label"), "03:00–03:59 · 100 tokens (100.0%)");
	assert.equal(row.getAttribute("aria-label"), "Mon · 200 tokens (100.0%)");
	hour.focus();
	assert.equal(ui.document.activeElement, hour);
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 100 tokens (100.0%)");
	press(hour, "ArrowRight");
	assert.equal(ui.document.activeElement, bars[4]);
	assert.equal(ui.element("chart-readout").textContent, "04:00–04:59 · 0 tokens (0.0%)");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [4]);
	const hour4 = bars[4];
	assert.ok(hour4);
	press(hour4, "End");
	assert.equal(ui.document.activeElement, bars[23]);
	assert.equal(ui.element("chart-readout").textContent, "23:00–23:59 · 0 tokens (0.0%)");
	const hour23 = bars[23];
	assert.ok(hour23);
	press(hour23, "Home");
	assert.equal(ui.document.activeElement, bars[0]);
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [0]);
	hour.focus();
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 100 tokens (100.0%)");
	hour.blur();
	assert.equal(ui.element("chart-readout").textContent, "peak 03:00 (100) · Mon (200)");
	row.focus();
	assert.equal(ui.element("chart-readout").textContent, "Mon · 200 tokens (100.0%)");
	press(row, "ArrowDown");
	assert.equal(ui.document.activeElement, rows[1]);
	assert.equal(ui.element("chart-readout").textContent, "Tue · 0 tokens (0.0%)");
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [1]);
	const tuesday = rows[1];
	assert.ok(tuesday);
	press(tuesday, "End");
	assert.equal(ui.document.activeElement, rows[6]);
	assert.equal(ui.element("chart-readout").textContent, "Sun · 0 tokens (0.0%)");
	const sunday = rows[6];
	assert.ok(sunday);
	press(sunday, "Home");
	assert.equal(ui.document.activeElement, rows[0]);
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [0]);
	row.blur();
	assert.equal(ui.element("chart-readout").textContent, "peak 03:00 (100) · Mon (200)");
	const refreshed = snapshot();
	refreshed.stats.rhythm = { hours: Array.from({ length: 24 }, (_, h) => h === 5 ? 50 : 0), weekdays: [80, 0, 0, 0, 0, 0, 0] };
	ui.element("reload").click();
	await ui.reply(refreshed);
	assert.equal(hour.getAttribute("aria-label"), "03:00–03:59 · 0 tokens (0.0%)");
	assert.equal(bars[5]?.getAttribute("aria-label"), "05:00–05:59 · 50 tokens (100.0%)");
	assert.equal(row.getAttribute("aria-label"), "Mon · 0 tokens (0.0%)");
	assert.equal(rows[6]?.getAttribute("aria-label"), "Sun · 80 tokens (100.0%)");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [5]);
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [6]);
	hour.focus();
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 0 tokens (0.0%)");
	assert.equal(child(wrap, ".rhythm-grid").parentElement, wrap);
});
