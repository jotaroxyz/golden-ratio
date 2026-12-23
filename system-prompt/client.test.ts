import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compose, parseConfig } from "./engine.js";
import type { EditorState, PromptConfig } from "./model.ts";

const html = readFileSync(new URL("./page.html", import.meta.url), "utf8");
let browserCount = 0;
const origin = "http://127.0.0.1:43210";
const token = "fixture+token/=";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type BrowserEvent = {
	key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean;
	defaultPrevented: boolean; target: Element | Target; clientY: number; returnValue?: string;
	dataTransfer: { effectAllowed: string; dropEffect: string; setData(type: string, value: string): void; getData(type: string): string };
	preventDefault(): void;
};
class Target {
	parent: Target | null = null;
	private listeners = new Map<string, ((event: BrowserEvent) => void)[]>();
	addEventListener(name: string, handler: (event: BrowserEvent) => void) {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]);
	}
	dispatch(name: string, event: BrowserEvent) {
		for (const handler of this.listeners.get(name) ?? []) handler(event);
		this.parent?.dispatch(name, event);
	}
	emit(name: string, fields: Partial<BrowserEvent> = {}) {
		const data: Record<string, string> = {};
		const event: BrowserEvent = {
			key: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, clientY: 0,
			defaultPrevented: false, target: this,
			preventDefault() { this.defaultPrevented = true; },
			dataTransfer: { effectAllowed: "", dropEffect: "", setData(key, value) { data[key] = value; }, getData(key) { return data[key] ?? ""; } },
			...fields,
		};
		this.dispatch(name, event);
		return event;
	}
}
class Element extends Target {
	children: Element[] = [];
	attributes: Record<string, string> = {};
	dataset: Record<string, string> = {};
	style: Record<string, string> = {};
	className = "";
	value = "";
	checked = false;
	disabled = false;
	hidden = false;
	required = false;
	open = false;
	type = "";
	id = "";
	title = "";
	tabIndex = 0;
	selectionStart = 0;
	selectionEnd = 0;
	scrollTop = 0;
	clientHeight = 300;
	draggable = false;
	download = "";
	href = "";
	files: { name: string; text(): Promise<string> }[] = [];
	html = "";
	private text = "";
	constructor(readonly tagName: string, readonly owner: { activeElement: Element | null }) { super(); }
	classList = {
		contains: (name: string) => this.className.split(/\s+/).includes(name),
		add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
		remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(" "); },
		toggle: (name: string, force?: boolean) => {
			const active = force ?? !this.classList.contains(name);
			if (active) this.classList.add(name); else this.classList.remove(name);
			return active;
		},
	};
	set textContent(value: string | number) { this.text = String(value); this.children = []; this.html = ""; }
	get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
	set innerHTML(value: string) { this.html = value; this.text = value.replace(/<[^>]*>/g, ""); this.children = []; }
	setAttribute(name: string, value: string) {
		this.attributes[name] = value;
		if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, char: string) => char.toUpperCase())] = value;
	}
	getAttribute(name: string) { return this.attributes[name]; }
	append(...children: (Element | string)[]) {
		for (const value of children) {
			const child = typeof value === "string" ? new Element("#TEXT", this.owner) : value;
			if (typeof value === "string") child.textContent = value;
			child.parent = this;
			this.children.push(child);
		}
	}
	replaceChildren(...children: Element[]) { this.text = ""; this.html = ""; for (const child of this.children) child.parent = null; this.children = []; this.append(...children); }
	remove() { if (this.parent instanceof Element) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
	contains(target: Target | null): boolean { return target === this || this.children.some((child) => child.contains(target)); }
	matches(selector: string) {
		if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
		if (selector.startsWith("#")) return this.id === selector.slice(1);
		if (selector.startsWith("[data-")) return selector.slice(6, -1) in this.dataset;
		return this.tagName.toLowerCase() === selector;
	}
	querySelectorAll(selector: string): Element[] {
		return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
	}
	querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
	focus() { this.owner.activeElement = this; }
	select() { this.setSelectionRange(0, this.value.length); }
	setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
	setRangeText(value: string, start: number, end: number) { this.value = this.value.slice(0, start) + value + this.value.slice(end); this.setSelectionRange(start + value.length, start + value.length); }
	click() {
		if (this.disabled) return;
		for (let parent = this.parent; parent; parent = parent.parent) if (parent instanceof Element && parent.disabled) return;
		this.emit("click");
	}
	showModal() { this.open = true; }
	close() { this.open = false; }
	getBoundingClientRect() { return { top: 0, height: 100 }; }
}

function state(): EditorState {
	return {
		config: { version: 2, enabled: true, active: "profile-one", profiles: [{
			id: "profile-one", name: "Working", mode: "blocks", raw: "retained raw", includeNew: true, interpolate: false, variables: {}, disabledTools: [],
			blocks: [{ id: "core", name: "Pi core", source: "pi", enabled: true, text: null }, { id: "context", name: "Context", source: "context:AGENTS", enabled: true, text: null }],
		}] },
		revision: "r1", history: [{ id: "previous /+", at: "2026-01-01T12:00:00Z", name: "Working" }],
		snapshot: {
			sources: [{ id: "pi", name: "Pi core", kind: "pi", text: "# Pi\nKeep {{literal}} & <system>", paths: [] }, { id: "context:AGENTS", name: "Context", kind: "context", text: '<context path="AGENTS.md">\n  obey\n</context>', paths: ["D:/repo/AGENTS.md"] }],
			defaultPrompt: '# Pi\nKeep {{literal}} & <system>\n\n<context path="AGENTS.md">\n  obey\n</context>',
			variables: { cwd: "D:/repo", model: "model-x", provider: "provider-x", date: "2026-01-01", time: "12:00" },
			cwd: "D:/repo", model: "model-x", provider: "provider-x", contextWindow: 128000,
			tools: ["read", "bash"], files: [{ path: "D:/repo/AGENTS.md", content: "# Rules\n<script>literal & safe</script>" }],
			skills: [{ name: "Review", description: "Review changes", filePath: "D:/skills/review/SKILL.md" }], capturedAt: "2026-01-01T12:00:00Z",
		},
		applied: { at: "2026-01-01T12:00:00Z", profile: null, prompt: "previously applied" },
	};
}

async function browser(width = 1400) {
	const elements = new Map<string, Element>();
	const doc = Object.assign(new Target(), { activeElement: null as Element | null, visibilityState: "visible" });
	const root = new Element("ROOT", doc); root.parent = doc;
	const stack = [root];
	for (const match of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gi)) {
		const [, closing, tag, attrs] = match;
		assert.ok(tag && attrs !== undefined);
		if (closing) { if (stack.length > 1) stack.pop(); continue; }
		const element = new Element(tag.toUpperCase(), doc);
		for (const attribute of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
			const [, key, value = ""] = attribute;
			assert.ok(key);
			element.setAttribute(key, value);
			if (["id", "class", "type", "value"].includes(key)) Object.assign(element, { [key === "class" ? "className" : key]: value });
			if (["hidden", "disabled", "checked", "open", "required"].includes(key)) Object.assign(element, { [key]: true });
		}
		stack.at(-1)!.append(element);
		if (element.id) elements.set(element.id, element);
		if (!/\/$/.test(attrs) && !["input", "meta", "hr", "br", "link"].includes(tag)) stack.push(element);
	}
	const element = (id: string) => { const found = elements.get(id); assert.ok(found, `unknown element #${id}`); return found; };
	const document = Object.assign(doc, { getElementById: element, createElement: (tag: string) => new Element(tag.toUpperCase(), doc), createTextNode: (text: string) => { const item = new Element("#TEXT", doc); item.textContent = text; return item; }, body: root });
	const location = { origin, pathname: "/", search: "?ignored=1", hash: `#token=${encodeURIComponent(token)}` };
	const replaced: string[] = [];
	const window = Object.assign(new Target(), {
		document,
		location,
		history: { replaceState(_state: unknown, _title: string, url: string) { replaced.push(url); location.hash = ""; } },
		getComputedStyle: () => ({ lineHeight: width <= 620 ? "28px" : "26px" }),
		matchMedia: (query: string) => ({ matches: width <= Number(query.match(/\d+/)![0]) }),
	});
	type Reply = { ok: boolean; status: number; json(): Promise<unknown> };
	type FetchOptions = { method?: string; body?: string; cache?: string; credentials?: string; redirect?: string; referrerPolicy?: string; headers?: Record<string, string> };
	const requests: { url: URL; method: string; body: { config: PromptConfig; revision: string }; options: FetchOptions }[] = [];
	const pending: { resolve(reply: Reply): void; reject(error: Error): void }[] = [];
	const intervals: { handler(): void; ms: number }[] = [];
	const downloads: Blob[] = [];
	const clipboard: string[] = [];
	class BrowserURL extends URL {
		static override createObjectURL(blob: Blob) { downloads.push(blob); return "blob:fixture"; }
		static override revokeObjectURL() {}
	}
	const fetch = (url: string, options: FetchOptions) => {
		requests.push({ url: new URL(url), method: options.method ?? "GET", body: options.body ? JSON.parse(options.body) : undefined, options });
		return new Promise<Reply>((resolve, reject) => pending.push({ resolve, reject }));
	};
	const mockWindow = Object.assign(window, {
		fetch,
		structuredClone,
		URL: BrowserURL,
		URLSearchParams,
		Blob,
		crypto: { randomUUID },
		navigator: { clipboard: { writeText: async (value: string) => { clipboard.push(value); } } },
		setInterval: (handler: () => void, ms: number) => { intervals.push({ handler, ms }); return 1; },
		setTimeout: () => 1,
	});
	type Loaded = {
		model: { draft: PromptConfig; revision: string; isDirty(): boolean };
		composition: { prompt: string; blocks: { id: string; live: boolean }[] };
		isDirty(): boolean; indentationEdit(text: string, start: number, end: number, outdent: boolean): { start: number; end: number; text: string; anchor: number; focus: number };
		literalMatches(text: string, query: string, sensitive: boolean): number[];
		literalRanges(text: string, query: string, sensitive: boolean): { start: number; end: number }[];
	};
	const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { value: mockWindow, configurable: true, writable: true });
	let loaded: Loaded;
	try {
		loaded = await import(new URL(`./client.js?browser=${++browserCount}`, import.meta.url).href) as Loaded;
	} finally {
		if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
		else delete (globalThis as { window?: unknown }).window;
	}
	const probe = {
		get draft() { return loaded.model.draft; },
		get revision() { return loaded.model.revision; },
		get composition() { return loaded.composition; },
		isDirty: loaded.isDirty, indentationEdit: loaded.indentationEdit, literalMatches: loaded.literalMatches, literalRanges: loaded.literalRanges,
	};
	return {
		element, document, window: mockWindow, replaced, requests, intervals, downloads, clipboard, probe,
		async reply(body: unknown, status = 200, index = 0) { const next = pending.splice(index, 1)[0]; assert.ok(next, "expected pending request"); next.resolve({ ok: status >= 200 && status < 300, status, json: async () => body }); await flush(); },
		async fail(index = 0) { const next = pending.splice(index, 1)[0]; assert.ok(next); next.reject(new Error(`network at ${origin}/api/config?token=${token}`)); await flush(); },
		type(id: string, value: string) { const input = element(id); input.focus(); input.value = value; input.setSelectionRange(value.length, value.length); input.emit("input"); },
		toggle(id: string, checked: boolean) { element(id).checked = checked; element(id).emit("change"); },
		choose(id: string, value: string) { element(id).value = value; element(id).emit("change"); },
		confirm(name?: string) { if (name !== undefined) element("dialog-name").value = name; element("dialog-form").emit("submit"); },
		key(key: string, fields: Partial<BrowserEvent> = {}) { return document.emit("keydown", { key, target: document.activeElement ?? document, ...fields }); },
		tick() { intervals[0]!.handler(); },
		guarded: () => mockWindow.emit("beforeunload").defaultPrevented,
		row(id: string) { const row = element("block-list").children.find((item) => item.dataset.block === id); assert.ok(row); return row; },
		post() { const request = requests.at(-1)!; assert.equal(request.method, "POST"); return request.body; },
	};
}

test("gates initial loading, retries failures, and authenticates only same-origin no-cache API calls", async () => {
	const ui = await browser();
	assert.equal(ui.element("controls").disabled, true);
	assert.equal(ui.key("s", { ctrlKey: true }).defaultPrevented, true);
	ui.element("save").click();
	assert.equal(ui.requests.length, 1);
	await ui.reply({ config: {} });
	assert.match(ui.element("load-status").textContent, /Load failed.*invalid/);
	assert.equal(ui.element("load-retry").hidden, false);
	ui.element("load-retry").click();
	await ui.reply({ error: `failed at ?token=${encodeURIComponent(token)} and ${token}` }, 503);
	assert.equal(ui.element("load-status").textContent.includes(token), false);
	assert.equal(ui.element("load-status").textContent.includes(encodeURIComponent(token)), false);
	ui.element("load-retry").click();
	await ui.reply(state());
	assert.equal(ui.element("controls").disabled, false);
	assert.equal(ui.element("load-gate").hidden, true);
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	assert.equal(ui.element("inspector").hidden, false);
	assert.equal(ui.element("editor-options").open, false);
	assert.equal(ui.element("wrap").checked, true);
	assert.equal(ui.element("gutter").hidden, true);
	assert.equal(ui.element("feedback-bar").hidden, true);
	assert.equal(ui.guarded(), false);
	assert.equal(ui.intervals[0]!.ms, 5000);
	assert.equal(ui.window.location.hash, "");
	assert.deepEqual(ui.replaced, ["/?ignored=1"]);
	for (const request of ui.requests) {
		assert.equal(request.url.origin, origin);
		assert.deepEqual([...request.url.searchParams], []);
		assert.equal(request.options.headers?.Authorization, `Bearer ${token}`);
		assert.equal(request.options.cache, "no-store");
		assert.equal(request.options.credentials, "same-origin");
		assert.equal(request.options.redirect, "error");
		assert.equal(request.options.referrerPolicy, "no-referrer");
	}
});

test("full prompt stays visible, updates as edited, and separates drafts from Pi default and last sent text", async () => {
	const ui = await browser();
	const initial = state();
	initial.config.enabled = false;
	initial.config.profiles[0]!.mode = "raw";
	initial.config.profiles[0]!.raw = "RETAINED_INACTIVE_PROFILE";
	initial.applied = null;
	await ui.reply(initial);
	const output = () => ui.element("preview-output").querySelector("pre")!;
	assert.equal(ui.element("inspector").hidden, false);
	assert.equal(ui.element("view-sent").disabled, true);
	assert.equal(ui.element("preview-output").children.length, 1);
	assert.match(output().html, /&lt;context path=&quot;AGENTS.md&quot;&gt;/);
	assert.doesNotMatch(output().html, /RETAINED_INACTIVE_PROFILE/);
	assert.equal(ui.element("prompt-state").textContent, "Pi default");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), initial.snapshot.defaultPrompt);

	const literal = "  FULL_DRAFT\n\t<literal> & {{cwd}}\n ";
	ui.type("editor", literal);
	assert.equal(ui.element("prompt-state").textContent, "Draft");
	assert.match(output().html, /^  FULL_DRAFT\n\t/);
	assert.equal(ui.element("preview-output").querySelectorAll("button").length, 0);
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), literal);
	const update = structuredClone(initial);
	update.snapshot.defaultPrompt += "\n\nNEW_NATIVE_INPUT";
	update.applied = { at: "now", profile: null, prompt: "  ACTUAL_SENT\n\t<system>\n " };
	ui.tick(); await ui.reply(update);
	assert.equal(ui.element("editor").value, literal);
	ui.choose("prompt-view", "sent");
	ui.type("editor", "newer draft");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), update.applied.prompt);
	ui.choose("prompt-view", "live");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), "newer draft");
	ui.element("save").click();
	await ui.reply({ config: ui.post().config, revision: "r2", history: [] });
	assert.equal(ui.element("prompt-state").textContent, "Saved");
	ui.element("pi-default").click();
	await ui.reply({ config: ui.post().config, revision: "r3", history: [] });
	assert.equal(ui.element("prompt-state").textContent, "Pi default");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), update.snapshot.defaultPrompt);
	ui.type("editor", "");
	assert.equal(output().html, "");
	assert.equal(output().getAttribute("aria-label"), "Empty system prompt");
	assert.equal(ui.element("token-total").textContent, "~0 tokens");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard.at(-1), "");
});

test("native overrides, custom duplication, off/live controls, keyboard moves, and drag order compose real blocks", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "Edited <literal> {{cwd}}");
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.text, "Edited <literal> {{cwd}}");
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.source, "pi");
	assert.match(ui.probe.composition.prompt, /^Edited <literal> \{\{cwd\}\}/);
	ui.element("block-off").click();
	assert.equal(ui.probe.composition.prompt, state().snapshot.sources[1]!.text);
	ui.element("block-live").click();
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.text, null);
	assert.equal(ui.probe.composition.prompt, state().snapshot.defaultPrompt);
	ui.element("duplicate-block").click();
	const duplicate = ui.probe.draft.profiles[0]!.blocks[1];
	assert.ok(duplicate);
	assert.equal(duplicate.source, null);
	assert.equal(duplicate.text, state().snapshot.sources[0]!.text);
	ui.element("editor-settings").click();
	ui.element("move-up").click();
	ui.element("options-close").click();
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.id, duplicate.id);
	const drag = ui.row(duplicate.id).emit("dragstart");
	ui.row("context").emit("drop", { dataTransfer: drag.dataTransfer, clientY: 90 });
	assert.equal(ui.probe.draft.profiles[0]!.blocks.at(-1)!.id, duplicate.id);
	ui.element("delete-block").click();
	assert.equal(ui.probe.draft.profiles[0]!.blocks.length, 2);
	ui.element("add-block").click(); ui.confirm("Instructions"); ui.type("editor", "  exact\n\ttext  ");
	assert.equal(ui.probe.draft.profiles[0]!.blocks.at(-1)!.text, "  exact\n\ttext  ");
	ui.toggle("include-new", false);
	const next = state(); next.snapshot.sources.push({ id: "new", name: "New source", kind: "extension", text: "new input", paths: [] });
	ui.tick(); await ui.reply(next);
	assert.equal(ui.probe.composition.blocks.length, 3);
	ui.toggle("include-new", true);
	assert.equal(ui.probe.composition.blocks.length, 4);
	ui.row("native:new").querySelector("button")!.click(); ui.type("editor", "new override");
	assert.equal(ui.probe.draft.profiles[0]!.blocks.at(-1)!.source, "new");
	assert.equal(ui.probe.draft.profiles[0]!.blocks.at(-1)!.text, "new override");
});

test("raw mode copies current composition, retains blocks, and interpolation is explicit and one-pass", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("mode-raw").click();
	assert.equal(ui.element("editor").value, state().snapshot.defaultPrompt);
	const blocks = plain(ui.probe.draft.profiles[0]!.blocks);
	ui.type("editor", "{{cwd}} | {{custom}} | {{pi}} | {{unknown}} | {{section:pi}}");
	ui.type("variable-name", "custom"); ui.type("variable-value", "{{model}}"); ui.element("variable-add").click();
	assert.match(ui.probe.composition.prompt, /^\{\{cwd\}\}/);
	ui.toggle("interpolate", true);
	assert.match(ui.probe.composition.prompt, /^D:\/repo \| \{\{model\}\} \| # Pi/);
	assert.match(ui.probe.composition.prompt, /\{\{unknown\}\}/);
	assert.match(ui.element("composition-warnings").textContent, /unknown/);
	assert.deepEqual(plain(ui.probe.draft.profiles[0]!.blocks), blocks);
	ui.element("mode-blocks").click();
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	assert.equal(ui.probe.composition.prompt, state().snapshot.defaultPrompt, "live text must remain literal even with interpolation on");
	ui.element("mode-raw").click();
	assert.equal(ui.element("editor").value, state().snapshot.defaultPrompt, "entering raw always starts from the current composition");
	ui.element("copy-prompt").click(); await flush();
	assert.equal(ui.clipboard[0], ui.probe.composition.prompt);
});

test("raw preview composes the live profile across interpolation, undo/redo, and reload", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.toggle("interpolate", true);
	ui.element("mode-raw").click();
	assert.equal(ui.probe.draft.profiles[0]!.interpolate, true);
	ui.type("editor", "{{cwd}}");
	assert.equal(ui.probe.draft.profiles[0]!.raw, "{{cwd}}");
	assert.equal(ui.probe.composition.prompt, "D:/repo");
	assert.equal(ui.element("preview-output").querySelector("pre")!.textContent, "D:/repo");
	assert.equal(ui.probe.composition.prompt, compose(plain(ui.probe.draft.profiles[0]!), state().snapshot).prompt);

	ui.element("undo").click();
	assert.equal(ui.element("editor").value, state().snapshot.defaultPrompt);
	assert.equal(ui.probe.composition.prompt, state().snapshot.defaultPrompt);
	ui.element("redo").click();
	assert.equal(ui.element("editor").value, "{{cwd}}");
	assert.equal(ui.probe.composition.prompt, "D:/repo");

	ui.toggle("interpolate", false);
	assert.equal(ui.probe.composition.prompt, "{{cwd}}");
	ui.toggle("interpolate", true);
	assert.equal(ui.probe.composition.prompt, "D:/repo");
	ui.type("editor", "prefix {{cwd}} suffix");
	assert.equal(ui.probe.composition.prompt, "prefix D:/repo suffix");
	ui.type("editor", "edited away");
	assert.equal(ui.probe.composition.prompt, "edited away");

	const reloaded = await browser(); await reloaded.reply(state());
	reloaded.toggle("interpolate", true);
	reloaded.element("mode-raw").click();
	const remote = state();
	remote.revision = "r2";
	remote.config.profiles[0]!.mode = "raw";
	remote.config.profiles[0]!.raw = "{{cwd}}";
	remote.config.profiles[0]!.interpolate = true;
	reloaded.element("reload-remote").click();
	assert.equal(reloaded.element("action-dialog").open, true);
	reloaded.confirm(); await reloaded.reply(remote);
	assert.equal(reloaded.element("editor").value, "{{cwd}}");
	assert.equal(reloaded.probe.composition.prompt, "D:/repo");
	assert.equal(reloaded.probe.composition.prompt, compose(plain(reloaded.probe.draft.profiles[0]!), remote.snapshot).prompt);
});

test("save completion preserves every newer model edit and pending variable; Pi default saves immediately", async () => {
	const ui = await browser();
	const initial = state(); initial.config.enabled = false;
	await ui.reply(initial);
	ui.type("editor", "first draft");
	ui.key("s", { metaKey: true });
	const submitted = plain(ui.post().config);
	assert.equal(submitted.enabled, true, "Apply enables custom composition");
	assert.equal(ui.post().revision, "r1");
	assert.equal(ui.guarded(), true);
	assert.equal(ui.element("editor").disabled, false);
	ui.type("editor", "newer draft"); ui.type("block-name", "New name"); ui.toggle("interpolate", true);
	ui.type("variable-name", "pending"); ui.type("variable-value", "not yet added");
	await ui.reply({ config: submitted, revision: "r2", history: [] });
	assert.equal(ui.element("editor").value, "newer draft");
	assert.equal(ui.element("block-name").value, "New name");
	assert.equal(ui.element("interpolate").checked, true);
	assert.equal(ui.element("variable-value").value, "not yet added");
	assert.equal(ui.probe.revision, "r2");
	assert.equal(ui.guarded(), true);
	ui.element("pi-default").click();
	const disabled = plain(ui.post().config);
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.profiles[0]!.blocks[0]!.text, "newer draft");
	assert.equal(disabled.profiles[0]!.variables.pending, undefined);
	await ui.reply({ config: disabled, revision: "r3", history: [] });
	assert.equal(ui.element("variable-name").value, "pending");
	ui.element("save").click();
	assert.equal(ui.post().config.profiles[0]!.variables.pending, "not yet added");
	assert.equal(ui.post().config.enabled, true, "Apply reactivates after Use Pi default");
	await ui.reply({ config: ui.post().config, revision: "r4", history: [] });
	assert.equal(ui.guarded(), false);
});

test("visible polling refreshes native inputs but retains form edits and resolves remote conflicts explicitly", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "local draft"); ui.type("block-name", "Local name");
	ui.type("block-search", "local");
	ui.element("find-toggle").click(); ui.type("find", "draft"); ui.type("replace", "replacement");
	ui.type("variable-name", "scratch"); ui.type("variable-value", "scratch value");
	ui.element("editor").setSelectionRange(2, 6);
	const update = state(); update.snapshot.sources[0]!.text = "new live source"; update.applied = { at: "now", profile: "old", prompt: "newly applied" };
	ui.tick(); await ui.reply(update);
	assert.equal(ui.element("editor").value, "local draft");
	assert.equal(ui.element("editor").selectionStart, 2);
	for (const [id, expected] of [["block-name", "Local name"], ["block-search", "local"], ["find", "draft"], ["replace", "replacement"], ["variable-name", "scratch"], ["variable-value", "scratch value"]] as const) assert.equal(ui.element(id).value, expected);
	ui.document.visibilityState = "hidden"; const count = ui.requests.length; ui.tick(); assert.equal(ui.requests.length, count);
	ui.document.visibilityState = "visible";
	update.revision = "remote-r2"; update.config.profiles[0]!.name = "Remote name";
	ui.tick(); await ui.reply(update);
	assert.equal(ui.element("conflict").hidden, false);
	assert.equal(ui.element("save").disabled, true);
	assert.equal(ui.probe.revision, "r1");
	assert.equal(ui.element("editor").value, "local draft");
	ui.element("keep-draft").click();
	assert.equal(ui.probe.revision, "remote-r2");
	assert.equal(ui.probe.draft.profiles[0]!.name, "Working");
	ui.element("save").click();
	assert.equal(ui.post().revision, "remote-r2");
	assert.equal(ui.post().config.profiles[0]!.variables.scratch, "scratch value");
	await ui.fail();
	assert.match(ui.element("status").textContent, /could not reach/);
	assert.equal(ui.element("status").textContent.includes(token), false);
	assert.equal(ui.element("retry").hidden, false);
	assert.equal(ui.guarded(), true);
});

test("HTTP 409 retains the draft and explicit reload is the only discard; stale GET cannot undo a successful POST", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "do not discard"); ui.element("save").click();
	await ui.reply({ error: "revision conflict" }, 409);
	assert.equal(ui.element("editor").value, "do not discard");
	assert.equal(ui.element("conflict").hidden, false);
	const remote = state(); remote.revision = "r2"; remote.config.profiles[0]!.blocks[0]!.text = "saved elsewhere";
	await ui.reply(remote);
	ui.element("reload-remote").click();
	assert.equal(ui.element("action-dialog").open, true);
	ui.confirm(); await ui.reply(remote);
	assert.equal(ui.element("editor").value, "saved elsewhere");
	assert.equal(ui.guarded(), false);

	ui.tick(); // an old GET remains in flight while the next write completes.
	ui.type("editor", "latest write"); ui.element("save").click();
	const written = plain(ui.post().config);
	await ui.reply({ config: written, revision: "r3", history: [] }, 200, 1);
	await ui.reply(remote);
	assert.equal(ui.probe.revision, "r3");
	assert.equal(ui.element("editor").value, "latest write");
	assert.equal(ui.guarded(), false);
});

test("a stale refresh failure cannot replace a successful save", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.tick();
	ui.type("editor", "saved draft"); ui.element("save").click();
	const written = plain(ui.post().config);
	await ui.reply({ config: written, revision: "r2", history: [] }, 200, 1);
	assert.equal(ui.probe.revision, "r2");
	await ui.fail(0);
	assert.equal(ui.probe.revision, "r2");
	assert.equal(ui.element("editor").value, "saved draft");
	assert.doesNotMatch(ui.element("status").textContent, /Refresh failed/);
});

test("pending variable edits invalidate an in-flight reload without being discarded", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("reload-remote").click();
	ui.type("variable-name", "pending"); ui.type("variable-value", "draft value");
	await ui.reply(state());
	assert.equal(ui.element("variable-name").value, "pending");
	assert.equal(ui.element("variable-value").value, "draft value");
	assert.match(ui.element("status").textContent, /Reload failed.*draft changed/);
});
test("a newer reload owns overlapping reads and cannot be replaced by recovery", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("tab-versions").click(); ui.element("version-list").querySelector("button")!.click(); ui.confirm();
	const recovered = state().config; recovered.profiles[0]!.blocks[0]!.text = "stale recovery";
	ui.element("reload-remote").click();
	await ui.reply({ config: recovered }, 200, 0);
	assert.notEqual(ui.element("editor").value, "stale recovery");
	await ui.reply(state(), 200, 0);
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	assert.equal(ui.probe.revision, "r1");
});

test("a save supersedes in-flight reload and recovery without losing the saved draft", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("reload-remote").click();
	ui.type("editor", "reload save wins"); ui.element("save").click();
	const written = plain(ui.post().config);
	await ui.reply({ config: written, revision: "r2", history: [] }, 200, 1);
	await ui.reply(state(), 200, 0);
	assert.equal(ui.probe.revision, "r2");
	assert.equal(ui.element("editor").value, "reload save wins");

	const recovery = await browser(); await recovery.reply(state());
	recovery.element("tab-versions").click(); recovery.element("version-list").querySelector("button")!.click(); recovery.confirm();
	recovery.type("editor", "recovery save wins"); recovery.element("save").click();
	const recoveryWritten = plain(recovery.post().config);
	await recovery.reply({ config: recoveryWritten, revision: "r2", history: [] }, 200, 1);
	await recovery.reply({ config: state().config }, 200, 0);
	assert.equal(recovery.probe.revision, "r2");
	assert.equal(recovery.element("editor").value, "recovery save wins");
	assert.doesNotMatch(recovery.element("status").textContent, /Recovery failed/);
});
test("changes, sources, and versions show actual data; recovery is local, undoable, and safe from in-flight edits", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "<script>draft & literal</script>"); ui.element("tab-changes").click();
	assert.ok(ui.element("diff-output").querySelectorAll(".add").length);
	assert.ok(ui.element("diff-output").querySelectorAll(".remove").length);
	const added = ui.element("diff-output").querySelectorAll(".diff-text").find((item) => item.html.includes("draft"))!;
	assert.match(added.html, /&lt;script&gt;/);
	assert.equal(added.html.includes("<script>"), false);
	ui.choose("diff-base", "applied");
	assert.match(ui.element("diff-output").textContent, /previously applied/);
	ui.element("tab-sources").click();
	assert.match(ui.element("source-list").textContent, /D:\/repo\/AGENTS.md/);
	assert.match(ui.element("source-list").textContent, /Review changes/);
	assert.match(ui.element("source-list").textContent, /bash/);
	const file = ui.element("source-list").querySelectorAll("details").find((item) => item.dataset.key?.startsWith("file:"))!;
	assert.match(file.querySelector("pre")!.html, /&lt;script&gt;/);
	ui.element("tab-versions").click(); ui.element("version-list").querySelector("button")!.click(); ui.confirm();
	assert.equal(ui.requests.at(-1)!.url.pathname, "/api/history");
	assert.equal(ui.requests.at(-1)!.url.searchParams.get("id"), "previous /+");
	assert.equal(ui.requests.at(-1)!.url.searchParams.get("token"), null);
	assert.equal(ui.requests.at(-1)!.options.headers?.Authorization, `Bearer ${token}`);
	ui.type("editor", "typed while recovering");
	const oldConfig = state().config; oldConfig.profiles[0]!.blocks[0]!.text = "historical";
	await ui.reply({ config: oldConfig });
	assert.equal(ui.element("editor").value, "typed while recovering");
	assert.match(ui.element("status").textContent, /draft changed/);
	ui.element("version-list").querySelector("button")!.click(); ui.confirm();
	await ui.reply({ config: oldConfig });
	assert.equal(ui.element("editor").value, "historical");
	assert.equal(ui.probe.revision, "r1");
	assert.equal(ui.requests.filter((request) => request.method === "POST").length, 0);
	ui.element("undo").click();
	assert.equal(ui.element("editor").value, "typed while recovering");
});

test("profile lifecycle, literal Markdown imports, JSON round-trip, and exports preserve the contract", async () => {
	const ui = await browser(); await ui.reply(state());
	assert.equal(ui.element("profile-delete").disabled, true);
	ui.element("profile-new").click(); ui.confirm("Experiment");
	assert.equal(ui.probe.draft.profiles.length, 2);
	assert.equal(ui.probe.draft.profiles[1]!.name, "Experiment");
	assert.equal(ui.probe.draft.profiles[1]!.blocks[0]!.text, null);
	ui.element("profile-duplicate").click(); ui.confirm("Copy");
	assert.equal(ui.probe.draft.profiles.length, 3);
	assert.notEqual(ui.probe.draft.profiles[1]!.blocks[0]!.id, ui.probe.draft.profiles[2]!.blocks[0]!.id);
	ui.element("profile-rename").click(); ui.confirm("Renamed");
	assert.equal(ui.probe.draft.profiles[2]!.name, "Renamed");
	ui.element("profile-delete").click(); assert.equal(ui.probe.draft.profiles.length, 2);
	ui.element("import-file").files = [{ name: "Imported.md", text: async () => "  {{cwd}}\n</textarea><script>x</script>\n " }];
	ui.element("import-file").emit("change"); await flush();
	const imported = plain(ui.probe.draft.profiles.at(-1)!);
	assert.equal(imported.mode, "raw"); assert.equal(imported.interpolate, false);
	assert.equal(ui.element("editor").value, imported.raw);
	assert.match(ui.element("preview-output").querySelector("pre")!.html, /&lt;\/textarea&gt;/);
	ui.element("profile-export").click(); ui.element("prompt-export").click();
	assert.deepEqual(JSON.parse(await ui.downloads[0]!.text()), imported);
	assert.equal(await ui.downloads[1]!.text(), imported.raw);
	ui.element("import-file").files = [{ name: "profile.json", text: async () => JSON.stringify(imported) }];
	ui.element("import-file").emit("change"); await flush();
	assert.equal(ui.probe.draft.profiles.at(-1)!.raw, imported.raw);
	assert.notEqual(ui.probe.draft.profiles.at(-1)!.id, imported.id);
	ui.element("import-file").files = [{ name: "bad.json", text: async () => '{"id":"incomplete"}' }];
	const before = plain(ui.probe.draft);
	ui.element("import-file").emit("change"); await flush();
	assert.deepEqual(plain(ui.probe.draft), before);
	assert.match(ui.element("status").textContent, /Import failed/);
});

test("profile disabled tools toggle, survive profile switches and saves, and cannot disappear after disabling", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("editor-settings").click();
	const toolInput = (name: string) => ui.element("disabled-tools").querySelectorAll("input").find((input) => input.dataset.tool === name);
	const bash = toolInput("bash");
	assert.ok(bash);
	bash.checked = true; bash.emit("change");
	assert.deepEqual(plain(ui.probe.draft.profiles[0]!.disabledTools), ["bash"]);
	assert.equal(ui.probe.isDirty(), true);
	const next = state();
	next.snapshot.tools = ["read"];
	next.config.profiles[0]!.disabledTools = ["bash"];
	ui.element("save").click();
	assert.deepEqual(plain(ui.post().config.profiles[0]!.disabledTools), ["bash"]);
	const saved = plain(ui.post().config);
	await ui.reply({ config: saved, revision: "r2", history: [] });
	ui.tick(); await ui.reply({ ...next, revision: "r2", history: [] });
	assert.ok(toolInput("bash"), "a disabled tool stays listed so it can be re-enabled");
	assert.equal(toolInput("bash")!.checked, true);
	toolInput("bash")!.checked = false; toolInput("bash")!.emit("change");
	assert.deepEqual(plain(ui.probe.draft.profiles[0]!.disabledTools), []);
	assert.equal(toolInput("bash")!.checked, false);
	ui.element("profile-duplicate").click(); ui.confirm("Copy");
	assert.deepEqual(plain(ui.probe.draft.profiles.at(-1)!.disabledTools), []);
});

test("block moves and drops validate before mutating and include materialization in one undo entry", async () => {
	const ui = await browser();
	const initial = state();
	initial.snapshot.sources.push({ id: "extra", name: "Extra", kind: "extension", text: "extra text", paths: [] });
	await ui.reply(initial);
	const order = () => plain(ui.probe.draft.profiles[0]!.blocks).map((block) => block.id);
	assert.deepEqual(order(), ["core", "context"]);
	ui.row("core").emit("keydown", { key: "ArrowDown", altKey: true });
	assert.deepEqual(order(), ["context", "core", "native:extra"]);
	assert.equal(ui.probe.isDirty(), true);
	ui.element("undo").click();
	assert.deepEqual(order(), ["core", "context"]);
	assert.equal(ui.probe.isDirty(), false);
	const drag = ui.row("core").emit("dragstart");
	ui.row("context").emit("drop", { dataTransfer: drag.dataTransfer, clientY: 10 });
	assert.deepEqual(order(), ["core", "context"]);
	assert.equal(ui.probe.isDirty(), false);
	ui.row("native:extra").emit("keydown", { key: "ArrowDown", altKey: true });
	assert.deepEqual(order(), ["core", "context"]);
	assert.equal(ui.probe.isDirty(), false);
});

test("switching profiles commits a pending variable to the current profile and changes the selection", async () => {
	const ui = await browser();
	const initial = state();
	initial.config.profiles.push({ ...structuredClone(initial.config.profiles[0]!), id: "profile-two", name: "Second", blocks: [] });
	await ui.reply(initial);
	ui.type("variable-name", "pending");
	ui.type("variable-value", "value");
	ui.choose("profile", "profile-two");
	assert.equal(ui.probe.draft.active, "profile-two");
	assert.equal(ui.element("profile").value, "profile-two");
	assert.equal(ui.probe.draft.profiles[0]!.variables.pending, "value");
	assert.equal(ui.probe.draft.profiles[1]!.variables.pending, undefined);
	assert.deepEqual([ui.element("variable-name").value, ui.element("variable-value").value], ["", ""]);
});

test("variable validation failures open editor options with a visible error", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("variable-name", "bad name");
	ui.type("variable-value", "value");
	ui.element("variable-add").click();
	assert.equal(ui.element("editor-options").open, true);
	assert.equal(ui.element("options-error").hidden, false);
	assert.match(ui.element("options-error").textContent, /use a name containing/);
	assert.equal(ui.document.activeElement, ui.element("variable-name"));
	ui.type("variable-name", "valid");
	ui.element("variable-add").click();
	assert.equal(ui.element("options-error").hidden, true);
	assert.equal(ui.probe.draft.profiles[0]!.variables.valid, "value");
});

test("confirm dialogs are modal for save shortcuts and report blocked actions", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "discard this draft");
	ui.element("reload-remote").click();
	assert.equal(ui.element("action-dialog").open, true);
	const event = ui.key("s", { ctrlKey: true });
	assert.equal(event.defaultPrevented, true);
	assert.equal(ui.requests.filter((request) => request.method === "POST").length, 0);
	assert.equal(ui.element("editor").value, "discard this draft");
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.text, "discard this draft");
	assert.equal(ui.element("action-dialog").open, true);
	assert.equal(ui.element("feedback-bar").hidden, false);
	assert.match(ui.element("status").textContent, /blocked.*dialog/);
	ui.confirm();
	await ui.reply(state());
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	ui.type("editor", "discard recovery");
	ui.element("tab-versions").click();
	ui.element("version-list").querySelector("button")!.click();
	assert.equal(ui.element("action-dialog").open, true);
	assert.equal(ui.key("s", { ctrlKey: true }).defaultPrevented, true);
	assert.equal(ui.requests.filter((request) => request.method === "POST").length, 0);
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.text, "discard recovery");
	ui.element("dialog-cancel").click();
});

test("local find/replace, indentation, variable chips, accessible tabs, and model undo leave native text undo alone", async () => {
	const ui = await browser(500); await ui.reply(state());
	ui.element("editor").focus();
	assert.equal(ui.key("f", { ctrlKey: true }).defaultPrevented, true);
	ui.type("editor", "one TWO one\nlast"); ui.type("find", "one"); ui.type("replace", "$& literal");
	assert.equal(ui.element("find-count").textContent, "–/2");
	ui.element("replace-all").click();
	assert.equal(ui.element("editor").value, "$& literal TWO $& literal\nlast");
	ui.element("editor").setSelectionRange(0, ui.element("editor").value.length);
	ui.element("editor").emit("keydown", { key: "Tab" });
	assert.equal(ui.element("editor").value, "  $& literal TWO $& literal\n  last");
	ui.element("editor").emit("keydown", { key: "Tab", shiftKey: true });
	assert.equal(ui.element("editor").value, "$& literal TWO $& literal\nlast");
	ui.element("editor").setSelectionRange(0, 0);
	ui.element("editor-settings").click();
	assert.equal(ui.element("editor-options").open, true);
	ui.toggle("show-lines", true);
	assert.equal(ui.element("wrap").checked, false);
	assert.equal(ui.element("gutter").hidden, false);
	ui.toggle("wrap", true);
	assert.equal(ui.element("show-lines").checked, false);
	assert.equal(ui.element("gutter").hidden, true);
	ui.element("variable-chips").querySelector("button")!.click();
	assert.equal(ui.element("editor-options").open, false);
	assert.equal(ui.document.activeElement, ui.element("editor"));
	assert.match(ui.element("editor").value, /^\{\{cwd\}\}/);
	assert.equal(ui.key("z", { ctrlKey: true }).defaultPrevented, false);
	ui.element("save").focus();
	assert.equal(ui.key("z", { ctrlKey: true }).defaultPrevented, true);
	ui.element("redo").click();
	assert.match(ui.element("editor").value, /^\{\{cwd\}\}/);
	assert.equal(ui.element("inspector").hidden, false);
	const tabEvent = ui.element("tab-preview").emit("keydown", { key: "ArrowRight" });
	assert.equal(tabEvent.defaultPrevented, true);
	assert.equal(ui.element("tab-changes").getAttribute("aria-selected"), "true");
	assert.equal(ui.element("tab-changes").tabIndex, 0);
	assert.equal(ui.element("tab-preview").tabIndex, -1);
	ui.element("toggle-nav").click();
	assert.equal(ui.element("toggle-nav").getAttribute("aria-expanded"), "true");
	ui.element("editor").focus();
	ui.key("Escape");
	assert.equal(ui.element("app").classList.contains("nav-open"), false);
	assert.equal(ui.element("toggle-nav").getAttribute("aria-expanded"), "false");
	assert.equal(ui.element("inspector").hidden, false);
	ui.element("tab-preview").click();
	assert.equal(ui.element("panel-preview").hidden, false);
	assert.deepEqual(plain(ui.probe.literalMatches("a.* A.*", ".*", false)), [1, 5]);
	assert.deepEqual(plain(ui.probe.indentationEdit("\nlast", 0, 0, false)), { start: 0, end: 0, text: "  ", anchor: 2, focus: 2 });
});

test("adding and deleting sections keeps selection, heading, and editor in one transaction", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("add-block").click(); ui.confirm("Instructions");
	const added = ui.probe.draft.profiles[0]!.blocks.at(-1)!;
	assert.equal(ui.element("editor").value, "");
	assert.equal(ui.element("block-name").value, "Instructions");
	assert.equal(ui.row(added.id).querySelector("button")!.getAttribute("aria-pressed"), "true");
	ui.type("editor", "fresh text");
	assert.equal(ui.probe.draft.profiles[0]!.blocks[0]!.text, null);
	assert.equal(ui.probe.draft.profiles[0]!.blocks.at(-1)!.text, "fresh text");
	ui.element("delete-block").click();
	const remaining = ui.probe.draft.profiles[0]!.blocks;
	assert.equal(remaining.some((block) => block.id === added.id), false);
	assert.equal(ui.element("block-name").value, remaining.at(-1)!.name);
});

test("case-insensitive find uses original-coordinate spans and never corrupts Unicode text", async () => {
	const ui = await browser(); await ui.reply(state());
	assert.deepEqual(plain(ui.probe.literalMatches("İabc", "abc", false)), [1]);
	assert.deepEqual(plain(ui.probe.literalRanges("İabc", "abc", false)), [{ start: 1, end: 4 }]);
	assert.deepEqual(plain(ui.probe.literalRanges("İabc", "i\u0307", false)), [{ start: 0, end: 1 }]);
	ui.type("editor", "İabc"); ui.element("find-toggle").click();
	ui.type("find", "abc"); ui.type("replace", "X");
	ui.element("replace-all").click();
	assert.equal(ui.element("editor").value, "İX");
	ui.type("editor", "İabc"); ui.type("find", "i\u0307"); ui.type("replace", "Y");
	ui.element("replace-all").click();
	assert.equal(ui.element("editor").value, "Yabc");
	ui.type("editor", "İabc"); ui.type("find", "abc");
	ui.element("find-next").click();
	assert.deepEqual([ui.element("editor").selectionStart, ui.element("editor").selectionEnd], [1, 4]);
});

test("pending variables stay owned by their profile across new, duplicate, import, delete, undo, and stale-status cases", async () => {
	{
		const ui = await browser(); await ui.reply(state());
		ui.type("variable-name", "pending"); ui.type("variable-value", "value");
		ui.element("profile-new").click(); ui.confirm("Experiment");
		assert.equal(ui.probe.draft.profiles[0]!.variables.pending, "value");
		assert.equal(ui.probe.draft.profiles[1]!.variables.pending, undefined);
		assert.deepEqual([ui.element("variable-name").value, ui.element("variable-value").value], ["", ""]);
	}
	{
		const ui = await browser(); await ui.reply(state());
		ui.type("variable-name", "pending"); ui.type("variable-value", "v");
		ui.element("profile-duplicate").click(); ui.confirm("Copy");
		assert.equal(ui.probe.draft.profiles[0]!.variables.pending, "v");
		assert.equal(ui.probe.draft.profiles.at(-1)!.variables.pending, "v");
	}
	{
		const ui = await browser(); await ui.reply(state());
		ui.type("variable-name", "pending"); ui.type("variable-value", "v");
		ui.element("import-file").files = [{ name: "Imported.md", text: async () => "hello" }];
		ui.element("import-file").emit("change"); await flush();
		assert.equal(ui.probe.draft.profiles[0]!.variables.pending, "v");
		assert.equal(ui.probe.draft.profiles.at(-1)!.variables.pending, undefined);
	}
	{
		const ui = await browser();
		const initial = state();
		initial.config.profiles.push({ ...structuredClone(initial.config.profiles[0]!), id: "profile-two", name: "Second", blocks: [] });
		await ui.reply(initial);
		ui.choose("profile", "profile-two");
		ui.type("variable-name", "leak"); ui.type("variable-value", "x");
		ui.element("profile-delete").click();
		assert.equal(ui.probe.draft.profiles.length, 1);
		assert.equal(ui.probe.draft.profiles[0]!.variables.leak, undefined);
		assert.deepEqual([ui.element("variable-name").value, ui.element("variable-value").value], ["", ""]);
	}
	{
		const ui = await browser();
		const initial = state();
		initial.config.profiles.push({ ...structuredClone(initial.config.profiles[0]!), id: "profile-two", name: "Second", blocks: [] });
		await ui.reply(initial);
		ui.choose("profile", "profile-two");
		ui.type("variable-name", "leak"); ui.type("variable-value", "y");
		ui.element("undo").click();
		assert.equal(ui.probe.draft.active, initial.config.active);
		assert.equal(ui.probe.draft.profiles.find((profile) => profile.id === initial.config.active)!.variables.leak, undefined);
		assert.equal(ui.probe.draft.profiles.find((profile) => profile.id === "profile-two")!.variables.leak, "y");
		assert.deepEqual([ui.element("variable-name").value, ui.element("variable-value").value], ["", ""]);
	}
	{
		const ui = await browser();
		const initial = state(); initial.config.profiles[0]!.variables.existing = "same";
		await ui.reply(initial);
		ui.type("variable-name", "existing"); ui.type("variable-value", "same");
		assert.match(ui.element("status").textContent, /Unsaved/);
		ui.element("variable-add").click();
		assert.equal(ui.probe.isDirty(), false);
		assert.doesNotMatch(ui.element("status").textContent, /Unsaved/);
	}
});

test("retrying failed reload and recovery requires fresh confirmation and preserves unconfirmed drafts", async () => {
	{
		const ui = await browser(); await ui.reply(state());
		ui.type("editor", "first dirty");
		ui.element("reload-remote").click(); ui.confirm();
		ui.type("editor", "newer dirty");
		await ui.fail();
		assert.match(ui.element("status").textContent, /Reload failed/);
		const requests = ui.requests.length;
		ui.element("retry").click();
		assert.equal(ui.element("action-dialog").open, true);
		ui.element("dialog-cancel").click();
		assert.equal(ui.requests.length, requests);
		assert.equal(ui.element("editor").value, "newer dirty");
		ui.element("retry").click(); ui.confirm();
		assert.equal(ui.requests.length, requests + 1);
		await ui.reply(state());
		assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	}
	{
		const ui = await browser(); await ui.reply(state());
		ui.type("editor", "first dirty");
		ui.element("tab-versions").click();
		ui.element("version-list").querySelector("button")!.click(); ui.confirm();
		ui.type("editor", "newer dirty");
		const oldConfig = state().config; oldConfig.profiles[0]!.blocks[0]!.text = "historical";
		await ui.reply({ config: oldConfig });
		assert.match(ui.element("status").textContent, /Recovery failed/);
		assert.equal(ui.element("editor").value, "newer dirty");
		ui.element("retry").click();
		assert.equal(ui.element("action-dialog").open, true);
		ui.confirm();
		await ui.reply({ config: oldConfig });
		assert.equal(ui.element("editor").value, "historical");
	}
});

test("CRLF content is canonicalized at boundaries without polling resets", async () => {
	const ui = await browser(); await ui.reply(state());
	const editor = ui.element("editor");
	let stored = editor.value.replace(/\r\n?/g, "\n");
	Object.defineProperty(editor, "value", {
		configurable: true,
		get() { return stored; },
		set(value: string) { stored = value.replace(/\r\n?/g, "\n"); editor.selectionStart = editor.selectionEnd = stored.length; },
	});
	const update = state(); update.snapshot.sources[0]!.text = "line1\r\nline2\r\nline3";
	ui.tick(); await ui.reply(update);
	assert.equal(editor.value, "line1\nline2\nline3");
	editor.setSelectionRange(1, 1);
	ui.tick(); await ui.reply(update);
	assert.equal(editor.selectionStart, 1);
	assert.equal(editor.value, "line1\nline2\nline3");

	const imported = await browser(); await imported.reply(state());
	imported.element("import-file").files = [{ name: "win.md", text: async () => "a\r\nb\rc" }];
	imported.element("import-file").emit("change"); await flush();
	assert.equal(imported.element("editor").value, "a\nb\nc");
	imported.element("save").click();
	const posted = imported.post();
	assert.equal(posted.config.profiles.at(-1)!.raw, "a\nb\nc");
	await imported.reply({ config: posted.config, revision: "r2", history: [] });
});

test("draft validation rejects invalid names and file-read failures without unhandled rejections", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("block-name", "");
	ui.element("save").click();
	const posted = ui.post();
	assert.doesNotThrow(() => parseConfig(posted.config));
	assert.equal(posted.config.profiles[0]!.blocks[0]!.name, "Pi core");
	await ui.reply({ config: posted.config, revision: "r2", history: [] });
	ui.element("profile-export").click();
	const payload = await ui.downloads[0]!.text();
	ui.element("import-file").files = [{ name: "saved.json", text: async () => payload }];
	ui.element("import-file").emit("change"); await flush();
	assert.doesNotMatch(ui.element("status").textContent, /Import failed/);

	const count = ui.probe.draft.profiles.length;
	ui.element("import-file").files = [{ name: ".md", text: async () => "content" }];
	ui.element("import-file").emit("change"); await flush();
	assert.match(ui.element("status").textContent, /Import failed.*nonempty profile name/);
	assert.equal(ui.probe.draft.profiles.length, count);

	ui.element("import-file").files = [{ name: "unreadable.md", text: async () => { throw new Error("read failed"); } }];
	ui.element("import-file").emit("change"); await flush();
	assert.match(ui.element("status").textContent, /Import failed.*read failed/);
	assert.equal(ui.element("import-file").value, "");
	assert.equal(ui.probe.draft.profiles.length, count);
});

test("unchanged source snapshots keep DOM identity while metadata updates", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.element("tab-sources").click();
	const before = ui.element("source-list").children[0];
	const metaBefore = ui.element("snapshot-meta").children[0];
	const update = state();
	update.snapshot = structuredClone(update.snapshot);
	update.snapshot.capturedAt = "2026-01-01T12:00:05Z";
	ui.tick(); await ui.reply(update);
	assert.equal(ui.element("source-list").children[0], before);
	assert.notEqual(ui.element("snapshot-meta").children[0], metaBefore);
});

test("task failures are cleared only by their own success and stale variable errors clear with pending input", async () => {
	const ui = await browser(); await ui.reply(state());
	let fail = true;
	ui.window.navigator.clipboard.writeText = async () => { if (fail) throw new Error("denied"); };
	ui.element("copy-prompt").click(); await flush();
	assert.match(ui.element("status").textContent, /Copy failed/);
	ui.element("import-file").files = [{ name: "ok.md", text: async () => "hello" }];
	ui.element("import-file").emit("change"); await flush();
	assert.match(ui.element("status").textContent, /Copy failed/);
	ui.element("save").click();
	assert.match(ui.element("status").textContent, /Copy failed/);
	await ui.reply({ config: ui.post().config, revision: "r2", history: [] });
	assert.match(ui.element("status").textContent, /Copy failed/);
	fail = false;
	ui.element("retry").click(); await flush();
	assert.doesNotMatch(ui.element("status").textContent, /Copy failed/);
	assert.equal(ui.element("status").textContent, "Prompt copied");

	const variable = await browser(); await variable.reply(state());
	variable.type("variable-name", "bad name"); variable.type("variable-value", "value");
	variable.element("variable-add").click();
	assert.equal(variable.element("options-error").hidden, false);
	variable.type("variable-name", ""); variable.type("variable-value", "");
	variable.element("variable-add").click();
	assert.equal(variable.element("options-error").hidden, true);
});

test("keyboard undo works from non-text controls, stale dialogs resolve against current profiles, and exports follow the displayed prompt", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "changed");
	ui.element("find-case").focus();
	const event = ui.key("z", { ctrlKey: true });
	assert.equal(event.defaultPrevented, true);
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);
	ui.type("editor", "changed again");
	ui.row("core").querySelector("input")!.focus();
	ui.key("z", { ctrlKey: true });
	assert.equal(ui.element("editor").value, state().snapshot.sources[0]!.text);

	const rename = await browser(); await rename.reply(state());
	rename.element("profile-rename").click();
	const next = state();
	next.revision = "r2";
	next.config.profiles = [{ ...structuredClone(next.config.profiles[0]!), id: "other", name: "Other", blocks: [] }];
	next.config.active = "other";
	rename.tick(); await rename.reply(next);
	rename.confirm("Renamed");
	assert.equal(rename.probe.draft.profiles[0]!.name, "Renamed");

	const duplicate = await browser(); await duplicate.reply(state());
	duplicate.element("profile-duplicate").click();
	const remote = state();
	remote.revision = "r2";
	remote.config.profiles = [{ ...structuredClone(remote.config.profiles[0]!), id: "other", name: "Other", raw: "NEW_RAW", blocks: [] }];
	remote.config.active = "other";
	duplicate.tick(); await duplicate.reply(remote);
	duplicate.confirm("Copy");
	assert.equal(duplicate.probe.draft.profiles.at(-1)!.raw, "NEW_RAW");

	const exported = await browser(); await exported.reply(state());
	exported.element("pi-default").click();
	await exported.reply({ config: exported.post().config, revision: "r2", history: [] });
	exported.element("prompt-export").click();
	assert.equal(await exported.downloads[0]!.text(), state().snapshot.defaultPrompt);
	const sentState = state();
	sentState.applied = { at: "now", profile: "p", prompt: "OLD SENT" };
	const sent = await browser(); await sent.reply(sentState);
	sent.choose("prompt-view", "sent");
	sent.element("prompt-export").click();
	assert.equal(await sent.downloads[0]!.text(), "OLD SENT");
});

test("draft validation blocks direct invalid model mutations and sent-view fallback updates metrics", async () => {
	const invalid = await browser(); await invalid.reply(state());
	invalid.probe.draft.profiles[0]!.blocks[0]!.name = "";
	invalid.element("save").click();
	assert.equal(invalid.requests.length, 1);
	assert.match(invalid.element("status").textContent, /Save failed/);
	invalid.probe.draft.profiles[0]!.blocks[0]!.name = "bad\tname";
	invalid.element("save").click();
	assert.equal(invalid.requests.length, 1);
	assert.match(invalid.element("status").textContent, /control characters/);

	const ui = await browser(); await ui.reply(state());
	ui.choose("prompt-view", "sent");
	const next = state(); next.applied = null;
	ui.tick(); await ui.reply(next);
	assert.equal(ui.element("prompt-view").value, "live");
	assert.match(ui.element("token-total").textContent, /~\d[\d,]* tokens/);
	assert.match(ui.element("preview-output").textContent, /Keep \{\{literal\}\}/);
});

test("raw mode round-trip preserves interpolate preference in checkbox and saved config", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.toggle("interpolate", true);
	assert.equal(ui.element("interpolate").checked, true);
	ui.element("mode-raw").click();
	assert.equal(ui.probe.draft.profiles[0]!.interpolate, true);
	assert.equal(ui.element("interpolate").checked, true);
	ui.element("mode-blocks").click();
	assert.equal(ui.element("interpolate").checked, true);
	ui.element("save").click();
	assert.equal(ui.post().config.profiles[0]!.interpolate, true);
	await ui.reply({ config: ui.post().config, revision: "r2", history: [] });
	ui.element("mode-raw").click();
	ui.element("save").click();
	assert.equal(ui.post().config.profiles[0]!.interpolate, true);
	await ui.reply({ config: ui.post().config, revision: "r3", history: [] });
});

test("newer task failures outrank persistent operation failures and Retry retries the displayed failure", async () => {
	const ui = await browser(); await ui.reply(state());
	ui.type("editor", "draft"); ui.element("save").click(); await ui.fail();
	assert.match(ui.element("status").textContent, /Save failed/);
	let copies = 0;
	ui.window.navigator.clipboard.writeText = async () => { copies++; throw new Error("denied"); };
	ui.element("copy-prompt").click(); await flush();
	assert.match(ui.element("status").textContent, /Copy failed/);
	assert.equal(ui.element("retry").hidden, false);
	const requestsBefore = ui.requests.length;
	ui.window.navigator.clipboard.writeText = async () => { copies++; };
	ui.element("retry").click(); await flush();
	assert.equal(copies, 2);
	assert.equal(ui.requests.length, requestsBefore);
	assert.match(ui.element("status").textContent, /Save failed/);
	ui.element("retry").click();
	assert.equal(ui.requests.length, requestsBefore + 1);
	await ui.reply({ config: ui.post().config, revision: "r2", history: [] });
	assert.doesNotMatch(ui.element("status").textContent, /Save failed/);

	const reverse = await browser(); await reverse.reply(state());
	let reverseCopies = 0;
	reverse.window.navigator.clipboard.writeText = async () => { reverseCopies++; throw new Error("denied"); };
	reverse.element("copy-prompt").click(); await flush();
	assert.match(reverse.element("status").textContent, /Copy failed/);
	reverse.type("editor", "draft"); reverse.element("save").click(); await reverse.fail();
	assert.match(reverse.element("status").textContent, /Save failed/);
	const reverseRequests = reverse.requests.length;
	reverse.element("retry").click();
	assert.equal(reverse.requests.length, reverseRequests + 1);
	assert.equal(reverseCopies, 1);
	await reverse.reply({ config: reverse.post().config, revision: "r2", history: [] });
});
