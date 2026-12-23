// @ts-check
/** @import { Elements, ElementId, PromptConfig, PromptProfile, PromptSnapshot, EditorState, Composition, Task, DocumentTask, Failure } from './client.js' */
/** @import { PromptBlock, PromptDocument } from './model.ts' */
import { compose, diffLines, DocumentOperations, estimateTokens, highlight, nextFailureSequence, parseConfig, parseProfile, PromptDocumentModel, RequestError, resolveBlocks } from "./engine.js";

const win = window;
const fragment = new win.URLSearchParams(win.location.hash.replace(/^#/, ""));
const authToken = fragment.get("token") ?? "";

if (authToken) {
	fragment.delete("token");
	const remaining = fragment.toString();
	win.history.replaceState(null, "", `${win.location.pathname}${win.location.search}${remaining ? `#${remaining}` : ""}`);
}
const secrets = authToken ? [authToken, encodeURIComponent(authToken), new win.URLSearchParams({ token: authToken }).toString().slice(6)] : [];
/** @template {ElementId} Id @param {Id} id @returns {Elements[Id]} */
const byId = (id) => /** @type {Elements[Id]} */ (win.document.getElementById(id));
/** @template {keyof HTMLElementEventMap} Event @param {ElementId} id @param {Event} event @param {(event: HTMLElementEventMap[Event]) => unknown} handler */
const listen = (id, event, handler) => byId(id).addEventListener(event, /** @type {EventListener} */ (handler));
const copyValue = (/** @type {any} */ value) => win.structuredClone(value);
const serialized = (/** @type {unknown} */ value) => JSON.stringify(value);
const normalizeNewlines = (/** @type {string} */ value) => value.replace(/\r\n?/g, "\n");
const singleLine = (/** @type {string} */ value) => value.replace(/[\r\n]/g, "");
const controlCharacters = /[\x00-\x1f\x7f]/;
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @param {unknown} value @returns {value is string[]} */
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
/** @param {unknown} value @param {string[]} keys @returns {value is Record<string, unknown>} */
const hasStrings = (value, keys) => isObject(value) && keys.every((key) => typeof value[key] === "string");
const DIFF_SIGN = { add: "+", remove: "−", same: " " };

const accepts = (/** @type {(value: unknown) => unknown} */ parse, /** @type {unknown} */ value) => {
	try {
		parse(value);
		return true;
	} catch {
		return false;
	}
};
/** @param {unknown} value @returns {value is PromptConfig} */
const validConfig = (value) => accepts(parseConfig, value);
/** @param {unknown} value @returns {PromptConfig} */
function validatedConfig(value) {
	const config = parseConfig(value);
	for (const profile of config.profiles) {
		if (controlCharacters.test(profile.name)) throw new Error("profile name must not contain control characters");
		for (const block of profile.blocks) if (controlCharacters.test(block.name)) throw new Error("block name must not contain control characters");
	}
	return config;
}

/** @param {unknown} value @returns {value is PromptDocument} */
const validDocument = (value) => isObject(value) && validConfig(value.config) && typeof value.revision === "string" && Array.isArray(value.history)
	&& value.history.every((entry) => hasStrings(entry, ["id", "at", "name"]));

/** @param {PromptProfile} profile @returns {PromptProfile} */
const normalizeProfile = (profile) => ({ ...profile, name: singleLine(profile.name), raw: normalizeNewlines(profile.raw),
	blocks: profile.blocks.map((block) => ({ ...block, name: singleLine(block.name), text: block.text === null ? null : normalizeNewlines(block.text) })),
	variables: Object.fromEntries(Object.entries(profile.variables).map(([key, value]) => [key, singleLine(value)])),
	disabledTools: [...(profile.disabledTools ?? [])] });
/** @param {PromptConfig} config @returns {PromptConfig} */
const normalizeConfig = (config) => ({ ...config, profiles: config.profiles.map(normalizeProfile) });
/** @param {PromptSnapshot} snapshot @returns {PromptSnapshot} */
const normalizeSnapshot = (snapshot) => ({ ...snapshot, defaultPrompt: normalizeNewlines(snapshot.defaultPrompt),
	variables: Object.fromEntries(Object.entries(snapshot.variables).map(([key, value]) => [key, normalizeNewlines(value)])),
	cwd: singleLine(snapshot.cwd), model: singleLine(snapshot.model), provider: singleLine(snapshot.provider),
	sources: snapshot.sources.map((source) => ({ ...source, name: singleLine(source.name), text: normalizeNewlines(source.text), paths: source.paths.map(singleLine) })),
	files: snapshot.files.map((file) => ({ ...file, path: singleLine(file.path), content: normalizeNewlines(file.content) })),
	skills: snapshot.skills.map((skill) => ({ ...skill, name: singleLine(skill.name), description: normalizeNewlines(skill.description), filePath: singleLine(skill.filePath) })),
	tools: snapshot.tools.map(singleLine),
	...(snapshot.toolSnippets ? { toolSnippets: Object.fromEntries(Object.entries(snapshot.toolSnippets).map(([key, value]) => [key, normalizeNewlines(value)])) } : {}),
	...(snapshot.toolGuidelines ? { toolGuidelines: Object.fromEntries(Object.entries(snapshot.toolGuidelines).map(([key, value]) => [key, value.map(normalizeNewlines)])) } : {}),
	...(snapshot.promptGuidelines ? { promptGuidelines: snapshot.promptGuidelines.map(normalizeNewlines) } : {}) });
/** @param {EditorState} state @returns {EditorState} */
const normalizeState = (state) => ({ ...state, config: normalizeConfig(state.config), snapshot: normalizeSnapshot(state.snapshot) });
/** @param {PromptDocument} document @returns {PromptDocument} */
const normalizeDocument = (document) => ({ ...document, config: normalizeConfig(document.config) });

/** @param {unknown} value @returns {value is EditorState} */
const validState = (value) => isObject(value) && validDocument(value) && isObject(value.snapshot)
	&& strings([value.snapshot.defaultPrompt, value.snapshot.cwd, value.snapshot.model, value.snapshot.provider, value.snapshot.capturedAt])
	&& Number.isFinite(value.snapshot.contextWindow) && isObject(value.snapshot.variables) && strings(Object.values(value.snapshot.variables))
	&& Array.isArray(value.snapshot.sources) && value.snapshot.sources.every((source) => hasStrings(source, ["id", "name", "text"])
		&& ["pi", "context", "extension"].includes(/** @type {string} */ (source.kind)) && strings(source.paths))
	&& strings(value.snapshot.tools) && Array.isArray(value.snapshot.files) && value.snapshot.files.every((file) => hasStrings(file, ["path", "content"]))
	&& Array.isArray(value.snapshot.skills) && value.snapshot.skills.every((skill) => hasStrings(skill, ["name", "description", "filePath"]))
	&& (value.applied === null || (hasStrings(value.applied, ["at", "prompt"]) && (value.applied.profile === null || typeof value.applied.profile === "string")));

/** @param {string} text @returns {{ folded: string; starts: number[]; ends: number[] }} */
function foldText(text) {
	let folded = "";
	/** @type {number[]} */
	const starts = [];
	/** @type {number[]} */
	const ends = [];
	let offset = 0;
	for (const character of text) {
		const lower = character.toLowerCase();
		for (let index = 0; index < lower.length; index++) {
			starts.push(offset);
			ends.push(offset + character.length);
		}
		folded += lower;
		offset += character.length;
	}
	return { folded, starts, ends };
}

/** @param {string} text @param {string} query @param {boolean} sensitive @returns {{ start: number; end: number }[]} */
export function literalRanges(text, query, sensitive) {
	if (!query) return [];
	/** @type {{ start: number; end: number }[]} */
	const ranges = [];
	if (sensitive) {
		for (let index = text.indexOf(query); index !== -1; index = text.indexOf(query, index + query.length)) ranges.push({ start: index, end: index + query.length });
		return ranges;
	}
	const haystack = foldText(text);
	const needle = foldText(query).folded;
	if (!needle) return ranges;
	for (let index = haystack.folded.indexOf(needle); index !== -1; index = haystack.folded.indexOf(needle, index + needle.length)) {
		const start = haystack.starts[index];
		const end = haystack.ends[index + needle.length - 1];
		if (start !== undefined && end !== undefined) ranges.push({ start, end });
	}
	return ranges;
}

export function literalMatches(/** @type {string} */ text, /** @type {string} */ query, /** @type {boolean} */ sensitive) {
	return literalRanges(text, query, sensitive).map((range) => range.start);
}

export function indentationEdit(/** @type {string} */ text, /** @type {number} */ start, /** @type {number} */ end, /** @type {boolean} */ outdent) {
	if (start === end && !outdent) return { start, end, text: "  ", anchor: start + 2, focus: start + 2 };
	const first = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
	const nextLine = text.indexOf("\n", end > start && text[end - 1] === "\n" ? end - 1 : end);
	const last = nextLine === -1 ? text.length : nextLine;
	const lines = text.slice(first, last).split("\n");
	const removed = outdent ? lines.map((line) => line.match(/^(?:\t| {1,2})/)?.[0].length ?? 0) : [];
	const replacement = outdent ? lines.map((line, index) => line.slice(removed[index])).join("\n") : `  ${lines.join("\n  ")}`;
	return { start: first, end: last, text: replacement, anchor: Math.max(first, start + (outdent ? -(removed[0] ?? 0) : 2)),
		focus: Math.max(first, end + (outdent ? -(text.slice(first, last).length - replacement.length) : lines.length * 2)) };
}

/** @param {string} name @param {PromptSnapshot} native @returns {PromptProfile} */
const createProfile = (name, native) => ({ id: win.crypto.randomUUID(), name, mode: /** @type {PromptProfile["mode"]} */ (native.sources.length ? "blocks" : "raw"),
	raw: native.defaultPrompt, includeNew: true, interpolate: false, variables: {}, disabledTools: [],
	blocks: native.sources.map((source) => ({ id: win.crypto.randomUUID(), name: source.name, source: source.id, enabled: true, text: null })) });

/** @param {PromptProfile} profile @param {string} [name] @returns {PromptProfile} */
function cloneProfile(profile, name = profile.name) {
	const copy = copyValue(profile);
	return { ...copy, id: win.crypto.randomUUID(), name, disabledTools: [...(copy.disabledTools ?? [])],
		blocks: copy.blocks.map((/** @type {PromptBlock} */ block) => ({ ...block, id: win.crypto.randomUUID() })) };
}

/** @param {string} text @param {string} filename @param {PromptSnapshot} native @returns {PromptProfile[]} */
export function importedProfiles(text, filename, native) {
	const normalized = normalizeNewlines(text);
	if (/\.(?:md|markdown|txt)$/i.test(filename)) {
		const name = singleLine(filename.replace(/\.[^.]+$/, "")).trim();
		if (!name) throw new Error("expected a nonempty profile name");
		const profile = parseProfile({ ...createProfile(name, native), mode: "raw", raw: normalized });
		return [normalizeProfile(profile)];
	}
	const value = JSON.parse(normalized);
	/** @type {PromptProfile[] | null} */
	let profiles = null;
	if (isObject(value)) {
		try {
			profiles = parseConfig(value).profiles;
		} catch {
			try {
				profiles = [parseProfile(value)];
			} catch {
				profiles = null;
			}
		}
	}
	if (!profiles) throw new Error("expected a version 2 config or a complete prompt profile");
	return profiles.map((profile) => cloneProfile(normalizeProfile(profile)));
}

/** @template {keyof HTMLElementTagNameMap} Tag
 * @param {Tag} tag @param {import('./client.d.ts').ElementOptions<Tag>} [options] @param {...(Node | string | number)} children @returns {HTMLElementTagNameMap[Tag]} */
const node = (tag, options = {}, ...children) => {
	const { attrs = {}, on = {}, dataset = {}, ...properties } = options;
	const element = Object.assign(win.document.createElement(tag), properties);
	Object.assign(element.dataset, dataset);
	for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
	for (const [event, handler] of Object.entries(on)) element.addEventListener(event, /** @type {EventListener} */ (handler));
	for (const child of children) element.append(typeof child === "number" ? String(child) : child);
	return element;
};
/** @param {Element} element @param {(Node | string)[]} children */
const setChildren = (element, children) => {
	element.replaceChildren();
	for (const child of children) element.append(child);
};
/** @param {string} text @param {() => unknown} action @param {import('./client.d.ts').ElementOptions<"button">} [options] */
const button = (text, action, options = {}) => node("button", { type: "button", on: { click: action }, ...options }, text);

/** @param {Element} element @param {string} property @param {unknown} value */
const setProp = (element, property, value) => {
	const target = /** @type {any} */ (element);
	if (target[property] !== value) target[property] = value;
};
/** @param {Element} element @param {string} name @param {string} value */
const setAttr = (element, name, value) => {
	if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};
/** @param {...any} entries */
const set = (...entries) => {
	for (let index = 0; index < entries.length; index += 3) setProp(byId(entries[index]), entries[index + 1], entries[index + 2]);
};

/** @param {ElementId} id @param {...any} entries */
const attrs = (id, ...entries) => {
	const element = byId(id);
	for (let index = 0; index < entries.length; index += 2) setAttr(element, entries[index], entries[index + 1]);
};
/** @param {unknown} a @param {unknown} b @returns {boolean} */
const sameKey = (a, b) => {
	if (Object.is(a, b)) return true;
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) if (!sameKey(a[index], b[index])) return false;
	return true;
};
const rendered = new WeakMap();

function renderCached(/** @type {ElementId} */ id, /** @type {unknown} */ value, /** @type {() => void} */ update) {
	const element = byId(id);
	if (rendered.has(element) && sameKey(rendered.get(element), value)) return;
	update();
	rendered.set(element, value);
}

function redact(/** @type {unknown} */ value) {
	let message = String(value).replace(/([?&]token=)[^\s&#]+/gi, "$1[redacted]");
	for (const secret of secrets) message = message.split(secret).join("[redacted]");
	return message;
}

/** @template T @param {() => Promise<T>} run @param {() => string} failure @returns {Promise<T>} */
const attempt = (run, failure) => {
	try {
		return run().catch(() => { throw new Error(failure()); });
	} catch {
		return Promise.reject(new Error(failure()));
	}
};

async function request(/** @type {string} */ path, /** @type {RequestInit} */ options = {}) {
	const url = new win.URL(path, win.location.origin);
	if (url.origin !== win.location.origin) throw new Error("invalid API origin");
	const headers = authToken ? { Authorization: `Bearer ${authToken}`, ...(options.headers ?? {}) } : options.headers;
	const response = await attempt(() => win.fetch(url.href, { cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer", ...options, headers,
	}), () => "could not reach the server");
	const body = await attempt(() => response.json(), () => response.ok ? "invalid server response" : `HTTP ${response.status}: request failed`);
	if (!response.ok) throw new RequestError(response.status, `HTTP ${response.status}: ${redact(isObject(body) && typeof body.error === "string" ? body.error : "request failed")}`);
	return body;
}
const fail = (/** @type {string} */ message) => { throw new Error(message); };
/** @template T @param {unknown} value @param {(value: unknown) => value is T} check @param {string} message @returns {T} */
const validated = (value, check, message) => check(value) ? value : fail(message);

const transport = {
	state: async () => normalizeState(validated(await request("/api/state"), validState, "invalid editor state")),
	save: async (/** @type {{ config: PromptConfig; revision: string }} */ submitted) => {
		const config = normalizeConfig(validatedConfig(submitted.config));
		return normalizeDocument(validated(await request("/api/config", { method: "POST", headers: { "Content-Type": "application/json" },
			body: serialized({ config, revision: submitted.revision }) }), validDocument, "invalid save response"));
	},
	history: async (/** @type {string} */ id) =>
		normalizeConfig(validated(await request(`/api/history?id=${encodeURIComponent(id)}`).then((result) => isObject(result) ? result.config : null), validConfig, "invalid revision response")),
};
export const model = new PromptDocumentModel();
export const ops = new DocumentOperations({ model, transport, describeError: (error) => redact(error instanceof Error ? error.message : error), onChange: () => render() });

/** @type {Map<Task, Failure & { seq: number }>} */
const taskFailures = new Map();
const taskAttempts = new Map();
/** @param {Task} task @param {unknown} error @param {(() => unknown) | null} [retry] */
function reportTaskFailure(task, error, retry = null) {
	taskFailures.set(task, { task, message: `${task} failed · ${redact(error instanceof Error ? error.message : error)}`, retry, seq: nextFailureSequence() });
	render();
}
/** @param {Task} task @param {boolean} [redraw] */
function clearTaskFailure(task, redraw = true) {
	const cleared = taskFailures.delete(task);
	if (cleared && redraw) renderChrome();
	return cleared;
}
function currentTaskFailure() {
	let latest = null;
	for (const failure of taskFailures.values()) if (!latest || failure.seq > latest.seq) latest = failure;
	return latest;
}
const activeFailure = () => {
	const task = currentTaskFailure();
	const operation = ops.failure;
	return operation && (!task || operation.seq > task.seq) ? operation : task;
};
/** @param {Task} task */
function startAttempt(task) {
	const next = (taskAttempts.get(task) ?? 0) + 1;
	taskAttempts.set(task, next);
	return next;
}
/** @param {Task} task @param {number} attempt */
const attemptCurrent = (task, attempt) => taskAttempts.get(task) === attempt;

/** @satisfies {[{ tab: ElementId; panel: ElementId; render: () => void }, ...{ tab: ElementId; panel: ElementId; render: () => void }[]]} */
const inspectorViews = [{ tab: "tab-preview", panel: "panel-preview", render: renderPreview }, { tab: "tab-changes", panel: "panel-changes", render: renderDiff },
	{ tab: "tab-sources", panel: "panel-sources", render: renderSources }, { tab: "tab-versions", panel: "panel-versions", render: renderVersions }];
let inspection = inspectorViews[0];
/** @type {Composition} */
export let composition;

// Inspector and editor UI state (document state lives in model/ops above).
const ui = { editorKey: "", editorText: "", editorSource: "", draggedId: "", dialogAction: /** @type {((value: string) => unknown) | null} */ (null),
	matches: /** @type {{ start: number; end: number }[]} */ ([]), selections: /** @type {Map<string, string | undefined>} */ (new Map()) };
let pendingOwnerId = "";
const activeProfile = () => /** @type {PromptProfile} */ (model.draft.profiles.find((profile) => profile.id === model.draft.active));
const currentBlock = () => composition?.blocks.find((block) => block.id === ui.selections.get(model.draft.active)) ?? composition?.blocks[0] ?? null;
/** @type {{ generation: number; revision: string; loaded: boolean; history: unknown; undo: number; redo: number; conflict: boolean; changed: boolean; dirty: boolean } | null} */
let dirtyCache = null;
function dirtyState() {
	const cache = dirtyCache;
	if (cache && cache.generation === model.draftGeneration && cache.revision === model.revision && cache.loaded === model.loaded
		&& cache.history === model.history && cache.undo === model.undoStack.length && cache.redo === model.redoStack.length
		&& cache.conflict === model.conflict) return cache;
	const changed = model.documentChanged();
	dirtyCache = { generation: model.draftGeneration, revision: model.revision, loaded: model.loaded, history: model.history,
		undo: model.undoStack.length, redo: model.redoStack.length, conflict: model.conflict, changed,
		dirty: changed || (model.loaded && model.hasPendingVariable()) };
	return dirtyCache;
}
const compositionCache = { generation: -1, snapshot: /** @type {PromptSnapshot | null} */ (null), value: /** @type {Composition | null} */ (null) };
function currentComposition() {
	const profile = activeProfile();
	if (compositionCache.value && compositionCache.generation === model.draftGeneration && compositionCache.snapshot === model.snapshot) return compositionCache.value;
	const value = compose(profile, model.snapshot);
	Object.assign(compositionCache, { generation: model.draftGeneration, snapshot: model.snapshot, value });
	return value;
}
const showsComposition = () => model.draft.enabled || dirtyState().changed;
function sentView() {
	const view = byId("prompt-view");
	if (view.value === "sent" && !model.applied) set("prompt-view", "value", "live");
	return view.value === "sent";
}
const displayedPrompt = () => sentView() ? model.applied?.prompt ?? "" : showsComposition() ? composition.prompt : model.snapshot.defaultPrompt;
export const isDirty = () => dirtyState().dirty;
const narrowScreen = () => win.matchMedia("(max-width: 620px)").matches;

function syncPendingInputs() {
	if (!model.hasPendingVariable()) pendingOwnerId = "";
	else if (!pendingOwnerId) pendingOwnerId = model.draft.active;
	const name = byId("variable-name");
	const value = byId("variable-value");
	name.value !== model.pendingVariable.name && (name.value = model.pendingVariable.name);
	value.value !== model.pendingVariable.value && (value.value = model.pendingVariable.value);
}

const redraw = (/** @type {boolean} */ textOnly = false) => {
	ops.notice = "";
	render(textOnly);
};
const changeConfig = (/** @type {(config: PromptConfig) => void} */ update, /** @type {string} */ group = "", /** @type {boolean} */ textOnly = false) =>
	model.mutate(update, group) && redraw(textOnly);
const undoModel = (/** @type {boolean} */ redo = false) => {
	if (!model.loaded) return false;
	const beforeActive = model.draft.active;
	const ownerId = pendingOwnerId || beforeActive;
	const pending = model.hasPendingVariable() ? { name: model.pendingVariable.name.trim(), value: model.pendingVariable.value } : null;
	if (!model.undo(redo)) return false;
	if (pending && model.draft.active !== beforeActive) {
		const ownerExists = model.draft.profiles.some((profile) => profile.id === ownerId);
		if (ownerExists && /^[\w.:-]+$/.test(pending.name)) {
			model.clearPendingVariable();
			pendingOwnerId = "";
			syncPendingInputs();
			model.mutate(() => {
				const owner = model.draft.profiles.find((profile) => profile.id === ownerId);
				if (owner) owner.variables = { ...owner.variables, [pending.name]: pending.value };
			});
		} else if (ownerExists) {
			pendingOwnerId = ownerId;
		} else {
			model.clearPendingVariable();
			pendingOwnerId = "";
			syncPendingInputs();
		}
	}
	redraw();
	return true;
};
const refreshState = async () => model.loaded && win.document.visibilityState === "visible" && (await ops.refresh());

const materializedBlocks = (/** @type {PromptProfile} */ profile) =>
	resolveBlocks(profile, model.snapshot).map(({ id, name, source, enabled, text }) => ({ id, name, source, enabled, text }));
const materialize = (/** @type {PromptProfile} */ profile) => (profile.blocks = materializedBlocks(profile));
const blockFor = (/** @type {string} */ id) => /** @type {PromptBlock} */ (materialize(activeProfile()).find((block) => block.id === id));

const changeBlock = (/** @type {(block: PromptBlock) => void} */ update, /** @type {string} */ group = "", /** @type {boolean} */ textOnly = false) =>
	currentBlock() && changeConfig(() => update(blockFor(/** @type {PromptBlock} */ (currentBlock()).id)), group, textOnly);
const whenLoaded = (/** @type {(...args: any[]) => unknown} */ action) => (/** @type {any[]} */ ...args) => model.loaded ? action(...args) : undefined;
const pushProfile = (/** @type {PromptProfile} */ profile) => Object.assign(model.draft, { profiles: [...model.draft.profiles, profile], active: profile.id });

const syncWrap = (/** @type {"wrap" | "show-lines"} */ changed) => {
	byId(changed).checked && (byId(changed === "wrap" ? "show-lines" : "wrap").checked = false);
	renderEditor();
};
const moveSelected = (/** @type {number} */ delta) => currentBlock() && moveBlock(/** @type {PromptBlock} */ (currentBlock()).id, delta);

function addVariable() {
	if (!model.loaded) return false;
	if (!model.hasPendingVariable()) {
		clearTaskFailure("Variable");
		return true;
	}
	const name = model.pendingVariable.name.trim();
	const value = model.pendingVariable.value;
	if (!/^[\w.:-]+$/.test(name)) {
		reportTaskFailure("Variable", new Error("use a name containing letters, numbers, _, ., : or -"), null);
		openOptions();
		byId("variable-name").focus();
		return false;
	}
	const ownerId = pendingOwnerId || model.draft.active;
	const ownerExists = model.draft.profiles.some((profile) => profile.id === ownerId);
	clearTaskFailure("Variable", false);
	model.clearPendingVariable();
	pendingOwnerId = "";
	syncPendingInputs();
	const changed = ownerExists && changeConfig(() => {
		const owner = model.draft.profiles.find((profile) => profile.id === ownerId);
		if (owner) owner.variables = { ...owner.variables, [name]: value };
	});
	!changed && renderChrome();
	return true;
}

const blockAction = (/** @type {string} */ action) => {
	ops.notice = `${action} blocked · close the open dialog first`;
	renderChrome();
};

function validateDraft() {
	try {
		validatedConfig(model.draft);
		return true;
	} catch (error) {
		ops.reportFailure("Save", error, applyDraft);
		return false;
	}
}

async function applyDraft() {
	if (byId("action-dialog").open) return blockAction("Apply");
	if (!model.loaded || ops.operationIs("Save") || model.conflict || !addVariable()) return;
	if (!validateDraft()) return;
	changeConfig(() => Object.assign(model.draft, { enabled: true }));
	byId("editor-options").open && closeOptions();
	await ops.save();
}

function ask(
	/** @type {string} */ title, /** @type {(value: string) => unknown} */ action, /** @type {string | undefined} */ value, /** @type {string} */ message = "", /** @type {string} */ confirm = "Create",
) {
	set("dialog-title", "textContent", title, "dialog-confirm", "textContent", confirm, "dialog-message", "hidden", !message,
		"dialog-message", "textContent", message, "dialog-name", "hidden", value === undefined, "dialog-name", "required", value !== undefined, "dialog-name", "value", value ?? "");
	ui.dialogAction = action;
	byId("action-dialog").showModal();
	byId(value !== undefined ? "dialog-name" : "dialog-cancel").focus();
	value !== undefined && byId("dialog-name").select();
}

const confirmDirty = (/** @type {string} */ title, /** @type {string} */ message, /** @type {string} */ confirm, /** @type {() => unknown} */ action) =>
	isDirty() ? ask(title, action, undefined, message, confirm) : action();

function selectBlock(/** @type {string} */ id) {
	ui.selections.set(model.draft.active, id);
	const modeChanged = activeProfile().mode === "raw" && switchMode("blocks");
	narrowScreen() && byId("app").classList.remove("nav-open");
	syncPaneButtons();
	if (!modeChanged) {
		renderNavigator();
		renderEditor();
		renderStats();
	}
}

const reorderPlan = (/** @type {PromptProfile} */ profile, /** @type {string} */ id, /** @type {string} */ target, /** @type {boolean} */ after) => {
	const blocks = resolveBlocks(profile, model.snapshot);
	const original = blocks.map((block) => block.id);
	const from = original.indexOf(id);
	if (from < 0 || id === target) return null;
	const next = [...original];
	const [moved] = next.splice(from, 1);
	const to = next.indexOf(target);
	moved !== undefined && next.splice(to < 0 ? next.length : to + Number(after), 0, moved);
	return next.every((blockId, index) => blockId === original[index]) ? null : next;
};
const reorder = (/** @type {string} */ id, /** @type {string} */ target, /** @type {boolean} */ after) => {
	if (!model.loaded) return false;
	const order = reorderPlan(activeProfile(), id, target, after);
	if (!order) return false;
	return changeConfig(() => {
		const blocks = materialize(activeProfile());
		activeProfile().blocks = order.map((blockId) => /** @type {PromptBlock} */ (blocks.find((block) => block.id === blockId)));
	});
};

function moveBlock(/** @type {string} */ id, /** @type {number} */ delta) {
	if (!model.loaded) return false;
	const blocks = resolveBlocks(activeProfile(), model.snapshot);
	const index = blocks.findIndex((block) => block.id === id);
	if (index < 0) return false;
	const target = blocks[index + delta];
	return Boolean(target && reorder(id, target.id, delta > 0));
}

const switchMode = (/** @type {PromptProfile["mode"]} */ mode) => {
	if (!model.loaded || activeProfile().mode === mode) return false;
	return changeConfig(() => {
		const profile = activeProfile();
		if (mode === "raw") {
			const raw = compose(profile, model.snapshot).prompt;
			Object.assign(profile, { mode, raw });
		} else {
			profile.mode = mode;
		}
	});
};

function editText() {
	if (!model.loaded || byId("editor").disabled) return;
	const editor = byId("editor");
	const text = normalizeNewlines(editor.value);
	editor.value !== text && (editor.value = text);
	ui.editorText = editor.value;
	const changed = activeProfile().mode === "raw" ? changeConfig(() => Object.assign(activeProfile(), { raw: text }), `text:${ui.editorKey}`, true)
		: changeBlock((block) => Object.assign(block, { text }), `text:${ui.editorKey}`, true);
	!changed && renderCursor();
}

function replaceRange(/** @type {number} */ start, /** @type {number} */ end, /** @type {string} */ text, /** @type {{ anchor: number; focus: number } | undefined} */ selection = undefined) {
	const editor = byId("editor");
	if (editor.disabled) return;
	editor.focus();
	editor.setSelectionRange(start, end);
	// insertText keeps the browser's textarea undo history where supported.
	typeof win.document.execCommand === "function" && win.document.execCommand("insertText", false, text) || editor.setRangeText(text, start, end, "end");
	selection && editor.setSelectionRange(selection.anchor, selection.focus);
	editText();
	updateFind();
}

function openOptions() {
	byId("profile-menu").open = false;
	byId("editor-options").open || byId("editor-options").showModal();
}

function closeOptions(/** @type {ElementId} */ focus = "editor-settings") {
	byId("editor-options").close();
	byId(focus).focus();
}

function insertVariable(/** @type {string} */ name) {
	if (!model.loaded || byId("editor").disabled) return;
	const { selectionStart: start, selectionEnd: end } = byId("editor");
	byId("editor-options").open && byId("editor-options").close();
	activeProfile().interpolate || changeConfig(() => Object.assign(activeProfile(), { interpolate: true }));
	replaceRange(start, end, `{{${name}}}`);
}

function openFind(/** @type {boolean} */ show = true) {
	set("find-bar", "hidden", !show);
	attrs("find-toggle", "aria-expanded", String(show));
	if (!show) return byId("editor").focus();
	const selection = byId("editor").value.slice(byId("editor").selectionStart, byId("editor").selectionEnd);
	selection && !selection.includes("\n") && (byId("find").value = selection);
	byId("find").focus();
	byId("find").select();
	updateFind();
}

let lineCache = /** @type {{ text: string | null; starts: number[] }} */ ({ text: null, starts: [0] });
function lineStartsOf(/** @type {string} */ text) {
	if (lineCache.text === text) return lineCache.starts;
	const starts = [0];
	for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
	lineCache = { text, starts };
	return starts;
}
function lineIndexAt(/** @type {string} */ text, /** @type {number} */ offset) {
	const starts = lineStartsOf(text);
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((starts[middle] ?? 0) <= offset) low = middle; else high = middle - 1;
	}
	return low;
}

let findCache = { text: /** @type {string | null} */ (null), query: /** @type {string | null} */ (null), sensitive: /** @type {boolean | null} */ (null) };
function computeMatches() {
	const text = ui.editorText;
	const query = byId("find").value;
	const sensitive = byId("find-case").checked;
	if (findCache.text === text && findCache.query === query && findCache.sensitive === sensitive) return ui.matches;
	ui.matches = literalRanges(text, query, sensitive);
	findCache = { text, query, sensitive };
	return ui.matches;
}
function refreshFindIndex() {
	if (byId("find-bar").hidden) return;
	const editor = byId("editor");
	const matches = ui.matches;
	const index = matches.findIndex((match) => match.start === editor.selectionStart);
	set("find-count", "textContent", matches.length ? `${index < 0 ? "–" : index + 1}/${matches.length}` : "0",
		...["find-prev", "find-next", "replace-one", "replace-all"].flatMap((id) => [id, "disabled", !matches.length || editor.disabled]));
}
function updateFind() {
	if (byId("find-bar").hidden) return;
	computeMatches();
	refreshFindIndex();
}

function findNext(/** @type {1 | -1} */ direction) {
	updateFind();
	if (!ui.matches.length) return;
	const editor = byId("editor");
	const cursor = editor.selectionStart;
	const exact = ui.matches.findIndex((match) => match.start === cursor);
	let index = exact >= 0 ? (exact + direction + ui.matches.length) % ui.matches.length : direction > 0 ? Math.max(0, ui.matches.findIndex((match) => match.start >= cursor))
		: (ui.matches.findLastIndex((match) => match.start <= cursor) + ui.matches.length) % ui.matches.length;
	const match = /** @type {{ start: number; end: number }} */ (ui.matches[index]);
	editor.focus();
	editor.setSelectionRange(match.start, match.end);
	!byId("wrap").checked && (editor.scrollTop = Math.max(0, lineIndexAt(ui.editorText, match.start) * parseFloat(win.getComputedStyle(editor).lineHeight) - editor.clientHeight / 2));
	syncGutter();
	refreshFindIndex();
	renderCursor();
}

function replaceMatch(/** @type {boolean} */ all) {
	updateFind();
	if (!ui.matches.length) return;
	const editor = byId("editor");
	const replacement = byId("replace").value;
	if (all) {
		/** @type {string[]} */
		const chunks = [];
		let last = 0;
		for (const match of ui.matches) {
			if (match.start < last) continue;
			chunks.push(editor.value.slice(last, match.start), replacement);
			last = match.end;
		}
		chunks.push(editor.value.slice(last));
		replaceRange(0, editor.value.length, chunks.join(""));
	} else {
		const match = ui.matches.find((item) => item.start >= editor.selectionStart) ?? /** @type {{ start: number; end: number }} */ (ui.matches[0]);
		replaceRange(match.start, match.end, replacement);
		findNext(1);
	}
}
let gutterTransform = "";
const syncGutter = () => {
	const transform = `translateY(-${byId("editor").scrollTop}px)`;
	if (gutterTransform !== transform) {
		byId("line-numbers").style.transform = transform;
		gutterTransform = transform;
	}
};

let cursorCache = { text: /** @type {string | null} */ (null), start: -1, end: -1 };
function renderCursor() {
	const editor = byId("editor");
	const text = ui.editorText;
	const start = editor.selectionStart;
	const end = editor.selectionEnd;
	if (cursorCache.text === text && cursorCache.start === start && cursorCache.end === end) return;
	cursorCache = { text, start, end };
	const starts = lineStartsOf(text);
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((starts[middle] ?? 0) <= start) low = middle; else high = middle - 1;
	}
	const line = low;
	set("cursor", "textContent", `Ln ${line + 1}, Col ${start - (starts[line] ?? 0) + 1}`,
		"selection-count", "textContent", end - start ? `${(end - start).toLocaleString()} selected` : "");
}

function renderChrome() {
	const loading = ops.operationIs("Load");
	const saving = ops.operationIs("Save");
	const failure = activeFailure();
	const errorText = failure?.message ?? "";
	const optionsError = taskFailures.get("Variable")?.message ?? "";
	const locked = !model.loaded || saving || model.conflict;
	const dirty = isDirty();
	const statusText = errorText || ([ [loading, "Loading…"], [saving, "Saving…"], [model.conflict, "Revision conflict"], [dirty, ops.notice ? `${ops.notice} · Unsaved` : "Unsaved"] ].find(([active]) => active)?.[1] ?? ops.notice);
	set("controls", "disabled", !model.loaded, "load-gate", "hidden", model.loaded, "load-status", "textContent", errorText || "Loading workspace…",
		"load-retry", "hidden", !errorText, "load-retry", "disabled", loading, "save", "disabled", locked, "save", "textContent", saving ? "Saving…" : "Apply");
	set("pi-default", "disabled", locked, "conflict", "hidden", !model.conflict, "options-error", "textContent", optionsError, "options-error", "hidden", !optionsError,
		"retry", "hidden", !model.loaded || !failure?.retry || model.conflict, "retry", "disabled", ops.operation !== null, "feedback-bar", "hidden", !model.loaded || !statusText);
	set("status", "textContent", statusText, "undo", "disabled", !model.loaded || !model.undoStack.length, "redo", "disabled", !model.loaded || !model.redoStack.length,
		"profile-delete", "disabled", !model.loaded || model.draft.profiles.length <= 1, "keep-draft", "disabled", !model.remote || saving, "reload-remote", "disabled", saving);
	attrs("app", "aria-busy", String(!model.loaded || saving), "save", "aria-busy", String(saving), "status", "data-tone", errorText ? "error" : dirty || model.conflict ? "dirty" : "");
	const gate = byId("load-gate");
	const failed = Boolean(errorText);
	if (gate.classList.contains("failed") !== failed) gate.classList.toggle("failed", failed);
}

function renderProfiles() {
	renderCached("profile", model.draft.profiles.map(({ id, name }) => [id, name]),
		() => setChildren(byId("profile"), model.draft.profiles.map((profile) => node("option", { value: profile.id }, profile.name))));
	set("profile", "value", model.draft.active, "profile", "title", model.draft.enabled ? "Custom prompt active" : "Pi default active");
}

/** @typedef {{ row: HTMLLIElement, checkbox: HTMLInputElement, button: HTMLButtonElement, name: HTMLSpanElement, marker: HTMLSpanElement | null }} BlockRow */
/** @type {Map<string, BlockRow>} */
const blockRows = new Map();
/** @type {Map<string, { name: string; content: string; paths: string; value: string }>} */
const blockHaystacks = new Map();
/** @type {string[]} */
let navigatorOrder = [];

/** @param {Composition["blocks"][number]} block */
function blockHaystack(block) {
	const paths = block.paths.join("\n");
	const cached = blockHaystacks.get(block.id);
	if (cached && cached.name === block.name && cached.content === block.content && cached.paths === paths) return cached.value;
	const value = `${block.name}\n${block.content}\n${paths}`.toLowerCase();
	blockHaystacks.set(block.id, { name: block.name, content: block.content, paths, value });
	return value;
}

/** @param {string} id @returns {BlockRow} */
function createBlockRow(id) {
	const checkbox = node("input", { type: "checkbox", dataset: { focus: `toggle:${id}` }, on: {
		change: (event) => changeConfig(() => Object.assign(blockFor(id), { enabled: /** @type {HTMLInputElement} */ (event.target).checked })),
	} });
	const name = node("span", {});
	const button = node("button", { type: "button", className: "block-select", dataset: { focus: `select:${id}` },
		on: { click: () => selectBlock(id) } }, name);
	/** @type {HTMLLIElement} */
	const row = node("li", { draggable: true, dataset: { block: id }, on: {
		keydown: (event) => {
			if (event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
				event.preventDefault();
				moveBlock(id, event.key === "ArrowUp" ? -1 : 1);
			}
		},
		dragstart: (event) => {
			ui.draggedId = id;
			event.dataTransfer?.setData("text/plain", id);
			Object.assign(event.dataTransfer ?? {}, { effectAllowed: "move" });
			row.classList.add("dragging");
		},
		dragend: () => {
			ui.draggedId = "";
			row.classList.remove("dragging");
		},
		dragover: (event) => {
			event.preventDefault();
			Object.assign(event.dataTransfer ?? {}, { dropEffect: "move" });
			row.classList.add("drop-target");
		},
		dragleave: () => row.classList.remove("drop-target"),
		drop: (event) => {
			event.preventDefault();
			const rect = row.getBoundingClientRect();
			reorder(ui.draggedId || event.dataTransfer?.getData("text/plain") || "", id, event.clientY > rect.top + rect.height / 2);
			ui.draggedId = "";
		},
	} }, checkbox, button);
	return { row, checkbox, button, name, marker: null };
}

function renderNavigator() {
	const profile = activeProfile();
	const selected = profile.mode === "blocks" ? currentBlock() : null;
	const query = byId("block-search").value.toLowerCase();
	const list = byId("block-list");
	const scroll = list.scrollTop;
	const focused = /** @type {HTMLElement | null} */ (win.document.activeElement)?.dataset.focus;
	const ids = new Set(composition.blocks.map((block) => block.id));
	for (const id of blockRows.keys()) if (!ids.has(id)) blockRows.delete(id);
	for (const id of blockHaystacks.keys()) if (!ids.has(id)) blockHaystacks.delete(id);
	/** @type {HTMLLIElement[]} */
	const rows = [];
	let visible = 0;
	for (const block of composition.blocks) {
		let data = blockRows.get(block.id);
		if (!data) {
			data = createBlockRow(block.id);
			blockRows.set(block.id, data);
		}
		const state = !block.available && block.live ? "Source unavailable" : block.source !== null && !block.live ? "Edited" : "";
		const active = selected?.id === block.id;
		const matches = !query || blockHaystack(block).includes(query);
		matches && visible++;
		setProp(data.row, "className", `block-row${active ? " selected" : ""}${block.enabled ? "" : " is-off"}`);
		setProp(data.row, "hidden", !matches);
		setProp(data.checkbox, "checked", block.enabled);
		setAttr(data.checkbox, "aria-label", `Include ${block.name}`);
		setProp(data.button, "title", [block.name, state, ...block.paths, "Alt+↑/↓ to reorder"].filter(Boolean).join("\n"));
		if (data.name.textContent !== block.name) data.name.textContent = block.name;
		setAttr(data.button, "aria-pressed", String(active));
		setAttr(data.button, "aria-label", `${block.name}${state ? `, ${state.toLowerCase()}` : ""}${block.enabled ? "" : ", excluded"}`);
		if (state && !data.marker) {
			data.marker = node("span", { className: "block-marker", attrs: { "aria-hidden": "true" } }, "·");
			data.button.append(data.marker);
		} else if (!state && data.marker) {
			data.marker.remove();
			data.marker = null;
		}
		rows.push(data.row);
	}
	const order = composition.blocks.map((block) => block.id);
	const sameOrder = order.length === navigatorOrder.length && order.every((id, index) => id === navigatorOrder[index]);
	if (!sameOrder) {
		setChildren(list, rows);
		navigatorOrder = order;
		if (list.scrollTop !== scroll) list.scrollTop = scroll;
		focused && [...list.querySelectorAll("[data-focus]")].map((element) => /** @type {HTMLElement} */ (element)).find((element) => element.dataset.focus === focused)?.focus();
	}
	set("no-blocks", "hidden", visible !== 0, "include-new", "checked", profile.includeNew);
}

let lineNumbersFor = "";
function renderEditor() {
	const profile = activeProfile();
	const block = currentBlock();
	const raw = profile.mode === "raw";
	const key = `${profile.id}:${raw ? "raw" : block?.id ?? "empty"}`;
	const text = raw ? profile.raw : block?.content ?? "";
	const editor = byId("editor");
	setTabs(["mode-blocks", "mode-raw"], raw ? 1 : 0);
	const keyChanged = ui.editorKey !== key;
	if (keyChanged || (text !== ui.editorSource && editor.value !== text)) {
		editor.value = text;
		keyChanged && (editor.scrollTop = 0);
		keyChanged && editor.setSelectionRange(0, 0);
	}
	ui.editorKey = key;
	ui.editorSource = text;
	ui.editorText = editor.value;
	const displayText = editor.value;
	attrs("editor", "aria-label", raw ? "Full raw prompt" : `${block?.name ?? "Block"} content`);
	if (block) {
		const state = !block.enabled ? "Excluded" : !block.available && block.live ? "Unavailable" : block.source !== null && !block.live ? "Edited" : "";
		const origin = block.paths.join(" · ") || block.source || "";
		const index = composition.blocks.findIndex((item) => item.id === block.id);
		set("block-kind", "textContent", state, "block-kind", "hidden", !state, "block-origin", "textContent", origin,
			"block-origin", "title", origin, "block-live", "disabled", block.source === null,
			"block-off", "textContent", block.enabled ? "Exclude" : "Include", "delete-block", "hidden", block.source !== null,
			"move-up", "disabled", index <= 0, "move-down", "disabled", index >= composition.blocks.length - 1);
		byId("block-name").value !== block.name && (byId("block-name").value = block.name);
		attrs("block-live", "aria-pressed", String(block.enabled && block.live), "block-edit", "aria-pressed", String(block.enabled && !block.live), "block-off", "aria-pressed", String(!block.enabled));
	}
	const showLines = byId("show-lines").checked && !byId("wrap").checked;
	set("block-heading", "hidden", raw || !block, "block-controls", "hidden", raw || !block, "raw-heading", "hidden", !raw,
		"editor-empty", "hidden", raw || Boolean(block), "editor", "disabled", !raw && !block, "interpolate", "checked", profile.interpolate,
		"gutter", "hidden", !showLines, "editor-size", "textContent", `~${estimateTokens(displayText).toLocaleString()} tokens · ${displayText.length.toLocaleString()} chars`,
		"editor", "wrap", byId("wrap").checked ? "soft" : "off");
	if (showLines && lineNumbersFor !== displayText) {
		const count = lineStartsOf(displayText).length;
		/** @type {string[]} */
		const numbers = new Array(count);
		for (let index = 0; index < count; index++) numbers[index] = String(index + 1);
		set("line-numbers", "textContent", numbers.join("\n"));
		lineNumbersFor = displayText;
	}
	syncGutter();
	renderCursor();
	updateFind();
}

function renderVariables() {
	const profile = activeProfile();
	const keys = Object.keys(profile.variables);
	renderCached("custom-variables", [profile.id, keys], () => setChildren(byId("custom-variables"), keys.map((key) => {
		const input = node("input", { type: "text", attrs: { "aria-label": `Value of ${key}` },
			on: { input: () => {
				const value = singleLine(input.value);
				input.value !== value && (input.value = value);
				changeConfig(() => (activeProfile().variables[key] = value), `variable:${profile.id}:${key}`);
			} } });
		return node("div", { className: "variable-row" }, node("code", {}, key), input,
			button("×", () => changeConfig(() => delete activeProfile().variables[key]), { className: "danger", attrs: { "aria-label": `Delete variable ${key}` } }));
	})));
	for (let index = 0; index < keys.length; index++) {
		const input = /** @type {HTMLInputElement} */ (byId("custom-variables").querySelectorAll("input")[index]);
		input.value !== (profile.variables[keys[index] ?? ""] ?? "") && (input.value = profile.variables[keys[index] ?? ""] ?? "");
	}
	renderCached("variable-chips", [model.snapshot.sources.map(({ id, name }) => [id, name]), keys],
		() => setChildren(byId("variable-chips"), /** @type {[string, string][]} */ ([...["cwd", "model", "provider", "date", "time", "pi"].map((key) => [key, key]),
			...model.snapshot.sources.map((source) => [`section:${source.id}`, source.name]), ...keys.map((key) => [key, key])]).map(([key, label]) =>
			button(`{{${label}}}`, () => insertVariable(key), { title: `Insert {{${key}}}` }))));
}

let toolsSnapshot = /** @type {PromptSnapshot | null} */ (null);
function renderTools() {
	const profile = activeProfile();
	const disabled = new Set(profile.disabledTools ?? []);
	if (model.snapshot !== toolsSnapshot) {
		toolsSnapshot = model.snapshot;
		model.knownTools = [...new Set([...model.snapshot.tools, ...model.draft.profiles.flatMap((item) => item.disabledTools ?? [])])];
	}
	const names = [...new Set([...model.knownTools, ...model.snapshot.tools, ...disabled])];
	model.knownTools = names;
	renderCached("disabled-tools", [profile.id, names, [...disabled]], () => setChildren(byId("disabled-tools"), names.length ? names.map((name) =>
		node("label", { className: "check-label" }, node("input", { type: "checkbox", checked: disabled.has(name), dataset: { tool: name },
			attrs: { "aria-label": `Disable ${name}` }, on: { change: (event) => changeConfig(() => Object.assign(activeProfile(), {
				disabledTools: /** @type {HTMLInputElement} */ (event.target).checked ? [...new Set([...(activeProfile().disabledTools ?? []), name])]
					: (activeProfile().disabledTools ?? []).filter((tool) => tool !== name), }), `tools:${profile.id}`) } }), name)) : [node("span", { className: "muted" }, "No tools")]));
}

/** @param {string} text */
function countLines(text) {
	if (!text) return 0;
	let lines = 1;
	for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
	return lines;
}

function renderStats() {
	const sent = sentView();
	const live = !sent && showsComposition();
	const prompt = sent ? model.applied?.prompt ?? "" : live ? composition.prompt : model.snapshot.defaultPrompt;
	const tokens = live ? composition.stats.tokens : estimateTokens(prompt);
	const lines = live ? composition.stats.lines : countLines(prompt);
	const size = model.snapshot.contextWindow;
	const percent = size > 0 ? tokens / size * 100 : 0;
	const block = currentBlock();
	set("token-total", "textContent", `~${tokens.toLocaleString()} tokens`, "context-label", "textContent", size > 0 ? `~${percent.toFixed(1)}% / ${size.toLocaleString()}` : "context unknown",
		"context-meter", "value", Math.min(percent, 100), "composition-stats", "textContent", `${prompt.length.toLocaleString()} chars · ${lines.toLocaleString()} lines`,
		"contribution", "textContent", live && activeProfile().mode === "blocks" && block
			? `${block.enabled ? `~${block.tokens.toLocaleString()}` : "0"} selected · ${tokens && block.enabled ? Math.round(block.tokens / tokens * 100) : 0}%` : "");
	const meter = byId("context-meter");
	const over = percent >= 90;
	if (meter.classList.contains("over") !== over) meter.classList.toggle("over", over);
	attrs("context-meter", "aria-valuetext", size > 0 ? `Estimated ${percent.toFixed(1)} percent of ${size} context tokens` : "Context window unknown");
}

function renderPreview() {
	const sent = sentView();
	const prompt = displayedPrompt();
	const warnings = !sent && showsComposition() ? [composition.unresolved.length ? `Unresolved: ${composition.unresolved.map((name) => `{{${name}}}`).join(", ")}` : "",
		composition.missing.length && activeProfile().mode === "blocks" ? `Missing live sources: ${composition.missing.join(", ")}` : ""].filter(Boolean) : [];
	set("view-sent", "disabled", !model.applied, "prompt-state", "textContent", sent ? model.applied ? "" : "Not sent" : dirtyState().changed ? "Draft" : model.draft.enabled ? "Saved" : "Pi default",
		"prompt-state", "title", sent ? model.applied?.at ?? "" : "");
	renderCached("preview-output", prompt, () => setChildren(byId("preview-output"), [
		node("pre", { className: "preview-raw", innerHTML: highlight(prompt), attrs: { "aria-label": prompt ? "Complete system prompt" : "Empty system prompt" } })]));
	set("composition-warnings", "hidden", !warnings.length, "composition-warnings", "textContent", warnings.join(" · "));
}

/** @param {string} before @param {string} after @returns {{ type: "same" | "remove" | "add"; text: string }[]} */
function fallbackDiff(before, after) {
	const a = before === "" ? [] : before.split("\n");
	const b = after === "" ? [] : after.split("\n");
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let suffix = 0;
	while (suffix < a.length - start && suffix < b.length - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
	/** @type {{ type: "same" | "remove" | "add"; text: string }[]} */
	const lines = [];
	for (let index = 0; index < start; index++) lines.push({ type: "same", text: /** @type {string} */ (a[index]) });
	for (let index = start; index < a.length - suffix; index++) lines.push({ type: "remove", text: /** @type {string} */ (a[index]) });
	for (let index = start; index < b.length - suffix; index++) lines.push({ type: "add", text: /** @type {string} */ (b[index]) });
	for (let index = a.length - suffix; index < a.length; index++) lines.push({ type: "same", text: /** @type {string} */ (a[index]) });
	return lines;
}

function renderDiff() {
	const base = byId("diff-base").value;
	const before = base === "applied" ? model.applied?.prompt ?? "" : model.snapshot.defaultPrompt;
	renderCached("diff-output", [base, before, composition.prompt, base === "applied" ? Boolean(model.applied) : false], () => {
		if (base === "applied" && !model.applied) {
			set("diff-summary", "textContent", "");
			setChildren(byId("diff-output"), [node("p", { className: "empty" }, "No prompt has been applied in this session")]);
			return;
		}
		/** @type {{ type: "same" | "remove" | "add"; text: string }[]} */
		let lines;
		try {
			lines = diffLines(before, composition.prompt);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			lines = fallbackDiff(before, composition.prompt);
		}
		let additions = 0;
		let removals = 0;
		let oldLine = 0;
		let newLine = 0;
		const rows = lines.map((line) => {
			if (line.type === "add") additions++;
			else if (line.type === "remove") removals++;
			return node("div", { className: `diff-line ${line.type}` }, node("span", { className: "line-number" }, line.type === "add" ? "" : String(++oldLine)),
				node("span", { className: "line-number" }, line.type === "remove" ? "" : String(++newLine)),
				node("span", { className: "diff-sign" }, DIFF_SIGN[line.type]), node("span", { className: "diff-text", innerHTML: highlight(line.text) || " " }));
		});
		setChildren(byId("diff-summary"), [node("span", { className: "diff-added" }, `+${additions}`), win.document.createTextNode(" / "), node("span", { className: "diff-removed" }, `−${removals}`)]);
		!additions && !removals && rows.unshift(node("p", { className: "empty" }, "No changes"));
		setChildren(byId("diff-output"), rows);
	});
}

/** @param {string} key @param {string} title @param {string} content @param {string} paths @param {Set<string | undefined>} openKeys */
const sourceDetail = (key, title, content, paths, openKeys) => node("details", { className: "source-detail", dataset: { key }, open: openKeys.has(key) },
	node("summary", {}, title), ...(paths ? [node("div", { className: "source-path" }, paths)] : []), node("pre", { innerHTML: highlight(content) }));

function renderSources() {
	const snapshot = model.snapshot;
	renderCached("snapshot-meta", [snapshot.model, snapshot.provider, snapshot.cwd, snapshot.capturedAt], () =>
		setChildren(byId("snapshot-meta"), [node("strong", {}, snapshot.model || "No model"), node("div", {}, snapshot.provider),
			node("div", {}, snapshot.cwd), node("div", { className: "source-path" }, `Captured ${formatTime(snapshot.capturedAt)}`)]));
	const key = [
		snapshot.sources.map((source) => [source.id, source.name, source.kind, source.text, source.paths]),
		snapshot.files.map((file) => [file.path, file.content]),
		snapshot.skills.map((skill) => [skill.name, skill.description, skill.filePath]),
		snapshot.tools,
	];
	renderCached("source-list", key, () => {
		const opened = new Set([...byId("source-list").querySelectorAll("details")].filter((detail) => detail.open).map((detail) => detail.dataset.key));
		/** @type {[string, number, HTMLElement[], string][]} */
		const groups = [
			["Native sections", snapshot.sources.length,
				snapshot.sources.map((source) => sourceDetail(`source:${source.id}`, `${source.name} · ${source.kind}`, source.text, source.paths.join("\n"), opened)), ""],
			["Context files", snapshot.files.length, snapshot.files.map((file) => sourceDetail(`file:${file.path}`, file.path, file.content, "", opened)), "No context files"],
			["Skills", snapshot.skills.length, snapshot.skills.map((skill) => sourceDetail(`skill:${skill.filePath}`, skill.name, skill.description, skill.filePath, opened)), "No skills"],
			["Tools", snapshot.tools.length, (() => {
				const list = node("div", { className: "tool-list" });
				for (const tool of snapshot.tools) list.append(node("code", {}, tool));
				return [list];
			})(), ""],
		];
		const sections = groups.map(([title, count, rows, empty]) => {
			const section = node("section", { className: "source-group" },
				node("h3", {}, node("span", {}, title), node("span", { className: "muted" }, count)));
			for (const row of (rows.length || !empty ? rows : [node("span", { className: "muted" }, empty)])) section.append(row);
			return section;
		});
		setChildren(byId("source-list"), sections);
	});
}

const formatTime = (/** @type {string} */ value) => Number.isNaN(new Date(value).getTime()) ? value
	: new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function renderVersions() {
	const recovering = ops.operation?.task === "Recovery" ? ops.operation.id : "";
	const saving = ops.operationIs("Save");
	renderCached("version-list", [model.history.map(({ id, at, name }) => [id, at, name]), recovering, saving], () => {
		const rows = model.history.map((entry) => node("div", { className: "version-row" }, node("div", {}, node("strong", {}, entry.name), node("time", { dateTime: entry.at }, formatTime(entry.at))),
			button(recovering === entry.id ? "Loading…" : "Recover",
				() => confirmDirty("Recover saved revision?", "Replace this draft with the saved revision. You can undo this change.", "Recover", () => void ops.recover(entry.id)),
				{ disabled: Boolean(recovering) || saving })));
		setChildren(byId("version-list"), rows.length ? rows : [node("p", { className: "empty" }, "No saved revisions yet")]);
	});
}

function renderInspector() {
	set("prompt-toolbar", "hidden", inspection !== inspectorViews[0], ...inspectorViews.flatMap((view) => [view.panel, "hidden", inspection !== view]));
	setTabs(inspectorViews.map((view) => view.tab), inspectorViews.indexOf(inspection));
	inspection.render();
}

function pruneSelections() {
	const ids = new Set(model.draft.profiles.map((profile) => profile.id));
	for (const id of ui.selections.keys()) if (!ids.has(id)) ui.selections.delete(id);
}

function render(/** @type {boolean} */ textOnly = false) {
	syncPendingInputs();
	renderChrome();
	if (!model.loaded) return;
	composition = currentComposition();
	pruneSelections();
	composition.blocks.some((block) => block.id === ui.selections.get(model.draft.active)) || ui.selections.set(model.draft.active, composition.blocks[0]?.id);
	if (!textOnly) renderProfiles();
	renderNavigator();
	renderEditor();
	if (!textOnly) {
		renderVariables();
		renderTools();
	}
	renderStats();
	renderInspector();
}

const setTabs = (/** @type {ElementId[]} */ ids, /** @type {number} */ selected) => ids.forEach((id, index) => {
	attrs(id, "aria-selected", String(index === selected), "tabindex", index === selected ? "0" : "-1");
	setProp(byId(id), "tabIndex", index === selected ? 0 : -1);
});

const wireTabs = (/** @type {ElementId[]} */ ids, /** @type {(index: number) => unknown} */ activate) => ids.forEach((id, index) => {
		listen(id, "click", () => model.loaded && activate(index));
		listen(id, "keydown", (event) => {
			const target = ({ ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: ids.length - 1 })[event.key];
			if (!model.loaded || target === undefined) return;
			event.preventDefault();
			const next = (target + ids.length) % ids.length;
			activate(next);
			byId(/** @type {ElementId} */ (ids[next])).focus();
		});
});

function download(/** @type {string} */ filename, /** @type {string} */ text, /** @type {string} */ type) {
	const url = win.URL.createObjectURL(new win.Blob([text], { type }));
	const link = node("a", { href: url, download: filename });
	win.document.body.append(link);
	link.click();
	link.remove();
	win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
}
const filename = (/** @type {string} */ name) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "prompt";

const copyPrompt = () => {
	const attempt = startAttempt("Copy");
	if (!win.navigator.clipboard?.writeText) {
		reportTaskFailure("Copy", new Error("clipboard unavailable; export the composed prompt instead"), copyPrompt);
		return;
	}
	const prompt = displayedPrompt();
	return Promise.resolve().then(() => win.navigator.clipboard.writeText(prompt)).then(() => {
		if (!attemptCurrent("Copy", attempt)) return;
		clearTaskFailure("Copy", false);
		ops.notice = "Prompt copied";
		renderChrome();
	}, (error) => {
		if (!attemptCurrent("Copy", attempt)) return;
		reportTaskFailure("Copy", error, copyPrompt);
	});
};

const addBlock = () => ask("Add section", (name) => {
	const id = win.crypto.randomUUID();
	changeConfig(() => {
		const profile = activeProfile();
		materialize(profile).push({ id, name, source: null, enabled: true, text: "" });
		ui.selections.set(profile.id, id);
	});
	byId("editor").focus();
}, "Untitled section");

const profileAction = (/** @type {ElementId} */ id, /** @type {() => unknown} */ action) => listen(id, "click", whenLoaded(() => {
	byId("profile-menu").open = false;
	action();
}));

function renameProfile() {
	const original = activeProfile();
	ask("Rename profile", (name) => changeConfig(() => {
		const profile = model.draft.profiles.find((item) => item.id === model.draft.active);
		if (profile) profile.name = name;
	}), original.name, "", "Rename");
}
const newProfile = () => ask("New profile from Pi", (name) => {
	if (!model.loaded || !addVariable()) return;
	changeConfig(() => pushProfile(createProfile(name, model.snapshot)));
}, "New profile");

function duplicateProfile() {
	const original = activeProfile();
	const sourceId = original.id;
	ask("Duplicate profile", (name) => {
		if (!model.loaded || !addVariable()) return;
		const profileId = model.draft.profiles.some((profile) => profile.id === sourceId) ? sourceId : model.draft.active;
		changeConfig(() => {
			const profile = model.draft.profiles.find((item) => item.id === profileId);
			if (profile) pushProfile(cloneProfile(profile, name));
		});
	}, `${original.name} copy`, "", "Duplicate");
}

function deleteProfile() {
	if (!model.loaded || model.draft.profiles.length <= 1) return;
	const activeId = model.draft.active;
	if (model.hasPendingVariable() && (pendingOwnerId || activeId) === activeId) {
		model.clearPendingVariable();
		pendingOwnerId = "";
		syncPendingInputs();
	}
	changeConfig(() => {
		const remaining = model.draft.profiles.filter((profile) => profile.id !== activeId);
		const next = remaining[0];
		if (!next) return;
		Object.assign(model.draft, { profiles: remaining, active: next.id });
	});
}
const blockLive = () => currentBlock()?.source !== null && changeBlock((block) => Object.assign(block, { text: null, enabled: true }));

function blockEdit() {
	changeBlock((block) => Object.assign(block, { text: currentBlock()?.content ?? "", enabled: true }));
	closeOptions("editor");
}

function duplicateBlock() {
	const original = currentBlock();
	if (!original) return;
	const id = win.crypto.randomUUID();
	changeConfig(() => {
		const blocks = materialize(activeProfile());
		blocks.splice(blocks.findIndex((block) => block.id === original.id) + 1, 0, { id, name: `${original.name} copy`, source: null, enabled: original.enabled, text: original.content });
		ui.selections.set(model.draft.active, id);
	});
	closeOptions("editor");
}

function deleteBlock() {
	const block = currentBlock();
	if (!block || block.source !== null) return;
	changeConfig(() => {
		const profile = activeProfile();
		const blocks = materialize(profile);
		const index = blocks.findIndex((item) => item.id === block.id);
		const remaining = blocks.filter((item) => item.id !== block.id);
		profile.blocks = remaining;
		const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
		if (next) ui.selections.set(profile.id, next.id);
		else ui.selections.delete(profile.id);
	});
	closeOptions();
}

function editorKeydown(/** @type {KeyboardEvent} */ event) {
	if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey || byId("editor").disabled) return;
	event.preventDefault();
	const editor = byId("editor");
	const edit = indentationEdit(editor.value, editor.selectionStart, editor.selectionEnd, event.shiftKey);
	replaceRange(edit.start, edit.end, edit.text, edit);
}
const findKeydown = (/** @type {KeyboardEvent} */ event) => event.key === "Enter" ? intercept(event, () => findNext(event.shiftKey ? -1 : 1)) : event.key === "Escape" && openFind(false);
const profileChange = () => {
	if (!model.loaded) return;
	const next = byId("profile").value;
	if (!addVariable()) return renderProfiles();
	if (!model.draft.profiles.some((profile) => profile.id === next)) return renderProfiles();
	changeConfig(() => (model.draft.active = next));
};

function pendingInput() {
	const nameInput = byId("variable-name");
	const valueInput = byId("variable-value");
	const name = singleLine(nameInput.value);
	const value = singleLine(valueInput.value);
	nameInput.value !== name && (nameInput.value = name);
	valueInput.value !== value && (valueInput.value = value);
	const hadPending = model.hasPendingVariable();
	model.setPendingVariable(name, value);
	if (model.hasPendingVariable()) {
		if (!hadPending || !model.draft.profiles.some((profile) => profile.id === pendingOwnerId)) pendingOwnerId = model.draft.active;
	} else pendingOwnerId = "";
	renderChrome();
}
const pendingKeydown = (/** @type {KeyboardEvent} */ event) => event.key === "Enter" && intercept(event, addVariable);

function dialogSubmit(/** @type {SubmitEvent} */ event) {
	event.preventDefault();
	const value = byId("dialog-name").value.trim();
	if (!byId("dialog-name").hidden && !value) return byId("dialog-name").focus();
	const action = ui.dialogAction;
	ui.dialogAction = null;
	byId("action-dialog").close();
	action?.(value);
}

function piDefault() {
	if (!model.loaded || ops.operationIs("Save") || model.conflict) return;
	try {
		validatedConfig({ ...model.draft, enabled: false });
	} catch (error) {
		ops.reportFailure("Save", error, piDefault);
		return;
	}
	byId("profile-menu").open = false;
	changeConfig(() => (model.draft.enabled = false));
	void ops.save();
}

function importChange() {
	const input = byId("import-file");
	const file = input.files?.[0];
	if (!file) return;
	const attempt = startAttempt("Import");
	void (async () => {
		try {
			const text = await file.text();
			if (!model.loaded || !attemptCurrent("Import", attempt)) return;
			const profiles = importedProfiles(text, file.name, model.snapshot);
			if (!addVariable()) return;
			clearTaskFailure("Import", false);
			changeConfig(() => Object.assign(model.draft, { profiles: [...model.draft.profiles, ...profiles], active: /** @type {PromptProfile} */ (profiles[0]).id }));
			ops.notice = `Imported ${profiles.length} ${profiles.length === 1 ? "profile" : "profiles"}`;
			renderChrome();
		} catch (error) {
			if (attemptCurrent("Import", attempt)) reportTaskFailure("Import", error, () => input.click());
		} finally {
			input.value = "";
			attemptCurrent("Import", attempt) && renderChrome();
		}
	})();
}

function retryFailure() {
	const failure = activeFailure();
	const retry = failure?.retry;
	if (!retry) return;
	if (failure?.task === "Reload") return confirmDirty("Reload saved configuration?", "Discard this draft and load the latest saved configuration.", "Reload", () => void retry());
	if (failure?.task === "Recovery") return confirmDirty("Recover saved revision?", "Replace this draft with the saved revision. You can undo this change.", "Recover", () => void retry());
	void retry();
}

function exportProfile() {
	try {
		validatedConfig(model.draft);
	} catch (error) {
		reportTaskFailure("Export", error, exportProfile);
		return;
	}
	clearTaskFailure("Export");
	download(`${filename(activeProfile().name)}.json`, `${JSON.stringify(activeProfile(), null, 2)}\n`, "application/json");
}

function exportPrompt() {
	try {
		validatedConfig(model.draft);
	} catch (error) {
		reportTaskFailure("Export", error, exportPrompt);
		return;
	}
	clearTaskFailure("Export");
	download(`${filename(activeProfile().name)}.md`, displayedPrompt(), "text/markdown;charset=utf-8");
}

function syncPaneButtons() {
	const navVisible = narrowScreen() ? byId("app").classList.contains("nav-open") : !byId("app").classList.contains("nav-collapsed");
	!navVisible && byId("navigator").contains(win.document.activeElement) && byId("editor").focus();
	set("navigator", "hidden", !navVisible);
	attrs("toggle-nav", "aria-expanded", String(navVisible));
}

const intercept = (/** @type {KeyboardEvent} */ event, /** @type {() => unknown} */ action) => {
	event.preventDefault();
	action();
};

const textInputTypes = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);
function isTypingTarget(/** @type {HTMLElement | null} */ target) {
	if (!target) return false;
	if (target.isContentEditable || target.tagName === "TEXTAREA") return true;
	return target.tagName === "INPUT" && textInputTypes.has(/** @type {HTMLInputElement} */ (target).type.toLowerCase());
}

function documentKeydown(/** @type {KeyboardEvent} */ event) {
	const modifier = event.ctrlKey || event.metaKey;
	const key = event.key.toLowerCase();
	const target = /** @type {HTMLElement | null} */ (event.target ?? win.document.activeElement);
	const typing = isTypingTarget(target);
	const undoAction = event.shiftKey || key === "y" ? "Redo" : "Undo";
	if (modifier && key === "s") return intercept(event, () => void applyDraft());
	if (!model.loaded) return;
	if (byId("action-dialog").open || byId("editor-options").open) {
		if (modifier && key === "f" && byId("composer").contains(win.document.activeElement)) {
			event.preventDefault();
			blockAction("Find");
		} else if (modifier && !typing && (key === "z" || key === "y")) {
			event.preventDefault();
			blockAction(undoAction);
		}
		return;
	}
	if (modifier && key === "f" && byId("composer").contains(win.document.activeElement)) return intercept(event, openFind);
	if (modifier && !typing && (key === "z" || key === "y")) return intercept(event, () => undoModel(event.shiftKey || key === "y"));
	if (event.key === "Escape") {
		!byId("find-bar").hidden && byId("composer").contains(win.document.activeElement) && openFind(false);
		byId("app").classList.remove("nav-open");
		syncPaneButtons();
	}
}

wireTabs(["mode-blocks", "mode-raw"], (index) => {
	switchMode(index ? "raw" : "blocks");
	closeOptions("editor");
});

wireTabs(inspectorViews.map((view) => view.tab), (index) => {
	inspection = /** @type {typeof inspection} */ (inspectorViews[index]);
	renderInspector();
});
listen("editor", "input", editText);

for (const event of /** @type {const} */ (["click", "keyup", "select"])) listen("editor", event, () => {
	renderCursor();
	refreshFindIndex();
});
listen("editor", "scroll", syncGutter);
listen("editor", "keydown", editorKeydown);

for (const [id, fn] of /** @type {const} */ ([
	["block-live", whenLoaded(blockLive)], ["block-edit", whenLoaded(blockEdit)],
	["block-off", () => changeBlock((block) => Object.assign(block, { enabled: !block.enabled }))], ["move-up", () => moveSelected(-1)],
	["move-down", () => moveSelected(1)], ["editor-settings", whenLoaded(openOptions)],
	["options-close", () => closeOptions()], ["duplicate-block", whenLoaded(duplicateBlock)],
	["delete-block", whenLoaded(deleteBlock)], ["add-block", whenLoaded(addBlock)],
	["empty-add", whenLoaded(addBlock)], ["variable-add", addVariable],
	["find-toggle", () => openFind(byId("find-bar").hidden)], ["find-close", () => openFind(false)],
	["find-prev", () => findNext(-1)], ["find-next", () => findNext(1)],
	["replace-one", () => replaceMatch(false)], ["replace-all", () => replaceMatch(true)],
	["undo", () => undoModel()], ["redo", () => undoModel(true)],
	["save", () => void applyDraft()], ["pi-default", piDefault],
	["copy-prompt", () => void copyPrompt()], ["load-retry", () => void ops.load()],
	["retry", retryFailure], ["keep-draft", () => ops.keepDraft()],
	["reload-remote", () => confirmDirty("Reload saved configuration?", "Discard this draft and load the latest saved configuration.", "Reload", () => void ops.reload())],
	["dialog-cancel", () => {
		byId("action-dialog").close();
		ui.dialogAction = null;
	}],
	["toggle-nav", () => {
		byId("app").classList.toggle(narrowScreen() ? "nav-open" : "nav-collapsed");
		syncPaneButtons();
	}],
])) {
	listen(/** @type {ElementId} */ (id), "click", fn);
}

for (const [id, event, fn] of /** @type {const} */ ([
	["block-name", "input", () => {
		const input = byId("block-name");
		const name = singleLine(input.value);
		if (input.value !== name) input.value = name;
		if (!name.trim() || controlCharacters.test(name)) return;
		currentBlock()?.name !== name && changeBlock((block) => Object.assign(block, { name }), `name:${ui.editorKey}`);
	}],
	["block-search", "input", () => model.loaded && renderNavigator()],
	["include-new", "change", () => changeConfig(() => {
		// retain currently visible sources when changing how future sources are handled.
		materialize(activeProfile());
		activeProfile().includeNew = byId("include-new").checked;
	})],
	["interpolate", "change", () => changeConfig(() => (activeProfile().interpolate = byId("interpolate").checked))],
	["editor-options", "cancel", () => byId("editor-settings").focus()], ["action-dialog", "cancel", () => (ui.dialogAction = null)],
	["dialog-form", "submit", dialogSubmit], ["profile", "change", whenLoaded(profileChange)],
	["variable-name", "input", pendingInput], ["variable-value", "input", pendingInput],
	["variable-name", "keydown", pendingKeydown], ["variable-value", "keydown", pendingKeydown],
	["find", "input", updateFind], ["find-case", "change", updateFind],
	["find", "keydown", findKeydown], ["diff-base", "change", renderDiff],
	["prompt-view", "change", () => model.loaded && [renderStats, renderPreview].forEach((draw) => draw())],
	["import-file", "change", whenLoaded(importChange)], ["wrap", "change", whenLoaded(() => syncWrap("wrap"))],
	["show-lines", "change", whenLoaded(() => syncWrap("show-lines"))],
])) {
	listen(/** @type {ElementId} */ (id), /** @type {any} */ (event), fn);
}

for (const [id, action] of /** @type {const} */ ([
	["profile-rename", renameProfile], ["profile-new", newProfile],
	["profile-duplicate", duplicateProfile], ["profile-delete", deleteProfile],
	["profile-export", exportProfile],
	["prompt-export", exportPrompt],
	["profile-import", () => byId("import-file").click()],
])) profileAction(/** @type {ElementId} */ (id), action);
win.addEventListener("resize", syncPaneButtons);
win.document.addEventListener("click", (event) => void (!byId("profile-menu").contains(/** @type {Node | null} */ (event.target)) && (byId("profile-menu").open = false)));
win.document.addEventListener("keydown", documentKeydown);

win.addEventListener("beforeunload", (event) => {
	if (ops.operationIs("Save") || isDirty()) {
		event.preventDefault();
		event.returnValue = "";
	}
});
let pollTimer = 0;
function pollState() {
	if (win.document.visibilityState === "visible") void refreshState();
}
function startPolling() {
	if (pollTimer || typeof win.setInterval !== "function") return;
	pollTimer = win.setInterval(pollState, 5000);
}
function stopPolling() {
	if (!pollTimer) return;
	typeof win.clearInterval === "function" && win.clearInterval(pollTimer);
	pollTimer = 0;
}
win.document.addEventListener("visibilitychange", () => {
	if (win.document.visibilityState === "visible") {
		startPolling();
		void refreshState();
	} else stopPolling();
});
startPolling();
syncPaneButtons();
void ops.load();
