// @ts-check
/// <reference path="./client.d.ts" />
/** @import { Elements, ElementId, PromptConfig, PromptProfile, PromptSnapshot, EditorState, Composition, Failure, Task, DocumentTask, Dialog, RevisionSummary } from './client.d.ts' */

/** @typedef {{ task: DocumentTask; generation: number; id: string }} DocumentOperation */

/** @template {ElementId} Id
 * @param {Id} id
 * @returns {Elements[Id]} */
const byId = (id) => /** @type {Elements[Id]} */ (document.getElementById(id));
/** @template {keyof HTMLElementEventMap} Event
 * @param {ElementId} id
 * @param {Event} event
 * @param {(event: HTMLElementEventMap[Event]) => unknown} handler */
const listen = (id, event, handler) => byId(id).addEventListener(event, /** @type {EventListener} */ (handler));
/** @template T @param {T} value */
const copyValue = (value) => structuredClone(value);
/** @param {unknown} value */
const serialized = (value) => JSON.stringify(value);
const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ""));
const authToken = fragment.get("token") ?? "";
if (authToken) {
	fragment.delete("token");
	const remaining = fragment.toString();
	window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${remaining ? `#${remaining}` : ""}`);
}
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @param {unknown} value @returns {value is unknown[]} */
const array = (value) => Array.isArray(value);
/** @param {unknown} value @returns {value is string[]} */
const strings = (value) => array(value) && value.every((item) => typeof item === "string");
/** @type {Partial<Record<DocumentTask, string>>} */
const CHANGED_MESSAGES = { Reload: "draft changed during reload; try again", Recovery: "draft changed while loading revision; recover again" };
/** @type {Record<import('./model.ts').DiffLine["type"], string>} */
const DIFF_SIGN = { add: "+", remove: "−", same: " " };

/** @template T @param {(value: unknown) => T} parse @param {unknown} value @returns {value is T} */
function accepts(parse, value) {
	try { parse(value); return true; }
	catch { return false; }
}

/** @param {unknown} value @returns {value is PromptProfile} */
const validProfile = (value) => accepts(parseProfile, value);
/** @param {unknown} value @returns {value is PromptConfig} */
const validConfig = (value) => accepts(parseConfig, value);

/** @param {unknown} value @returns {value is import('./model.ts').PromptDocument} */
function validDocument(value) {
	return isObject(value) && validConfig(value.config) && typeof value.revision === "string" && array(value.history) &&
		value.history.every((entry) => isObject(entry) && strings([entry.id, entry.at, entry.name]));
}

/** @param {unknown} value @returns {value is EditorState} */
function validState(value) {
	if (!isObject(value) || !validDocument(value) || !isObject(value.snapshot)) return false;
	const native = value.snapshot;
	return strings([native.defaultPrompt, native.cwd, native.model, native.provider, native.capturedAt]) &&
		Number.isFinite(native.contextWindow) && isObject(native.variables) && strings(Object.values(native.variables)) &&
		array(native.sources) && native.sources.every((source) => isObject(source) && strings([source.id, source.name, source.text]) && (source.kind === "pi" || source.kind === "context" || source.kind === "extension") && strings(source.paths)) &&
		strings(native.tools) && array(native.files) && native.files.every((file) => isObject(file) && strings([file.path, file.content])) &&
		array(native.skills) && native.skills.every((skill) => isObject(skill) && strings([skill.name, skill.description, skill.filePath])) &&
		(value.applied === null || (isObject(value.applied) && strings([value.applied.at, value.applied.prompt]) && (value.applied.profile === null || typeof value.applied.profile === "string")));
}

/** @param {string} text @param {string} query @param {boolean} sensitive */
function literalMatches(text, query, sensitive) {
	if (!query) return [];
	const haystack = sensitive ? text : text.toLowerCase();
	const needle = sensitive ? query : query.toLowerCase();
	const matches = [];
	for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length)) matches.push(index);
	return matches;
}

/** @param {string} text @param {number} start @param {number} end @param {boolean} outdent */
function indentationEdit(text, start, end, outdent) {
	if (start === end && !outdent) return { start, end, text: "  ", anchor: start + 2, focus: start + 2 };
	const first = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
	const lastSelected = end > start && text[end - 1] === "\n" ? end - 1 : end;
	const nextLine = text.indexOf("\n", lastSelected);
	const last = nextLine === -1 ? text.length : nextLine;
	let total = 0, firstDelta = 0;
	const replacement = text.slice(first, last).split("\n").map((line, index) => {
		const removed = outdent ? (line.match(/^(?:\t| {1,2})/)?.[0].length ?? 0) : 0;
		const delta = outdent ? -removed : 2;
		if (index === 0) firstDelta = delta;
		total += delta;
		return outdent ? line.slice(removed) : `  ${line}`;
	}).join("\n");
	return { start: first, end: last, text: replacement, anchor: Math.max(first, start + firstDelta), focus: Math.max(first, end + total) };
}

/** @param {string} name @param {PromptSnapshot} native @returns {PromptProfile} */
function createProfile(name, native) {
	return {
		id: crypto.randomUUID(), name, mode: native.sources.length ? "blocks" : "raw", raw: native.defaultPrompt,
		blocks: native.sources.map((source) => ({ id: crypto.randomUUID(), name: source.name, source: source.id, enabled: true, text: null })),
		includeNew: true, interpolate: false, variables: {}, disabledTools: [],
	};
}

/** @param {PromptProfile} profile @param {string} [name] @returns {PromptProfile} */
function cloneProfile(profile, name = profile.name) {
	const copy = copyValue(profile);
	return { ...copy, id: crypto.randomUUID(), name, disabledTools: [...(copy.disabledTools ?? [])], blocks: copy.blocks.map((block) => ({ ...block, id: crypto.randomUUID() })) };
}

/** @param {string} text @param {string} filename @param {PromptSnapshot} native @returns {PromptProfile[]} */
function importedProfiles(text, filename, native) {
	if (/\.(?:md|markdown|txt)$/i.test(filename)) return [{ ...createProfile(filename.replace(/\.[^.]+$/, ""), native), mode: "raw", raw: text }];
	/** @type {unknown} */
	const value = JSON.parse(text);
	const profiles = validConfig(value) ? value.profiles : validProfile(value) ? [value] : null;
	if (!profiles) throw new Error("expected a version 2 config or a complete prompt profile");
	return profiles.map((profile) => cloneProfile(profile));
}

/** @template {keyof HTMLElementTagNameMap} Tag
 * @param {Tag} tag
 * @param {import('./client.d.ts').ElementOptions<Tag>} [options]
 * @param {...(Node | string | number)} children
 * @returns {HTMLElementTagNameMap[Tag]} */
function node(tag, options = {}, ...children) {
	const { attrs = {}, on = {}, dataset = {}, ...properties } = options;
	const element = Object.assign(document.createElement(tag), properties);
	Object.assign(element.dataset, dataset);
	for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
	for (const [event, handler] of Object.entries(on)) element.addEventListener(event, /** @type {EventListener} */ (handler));
	element.append(...children.map((child) => typeof child === "number" ? String(child) : child));
	return element;
}

/** @param {string} text
 * @param {() => unknown} action
 * @param {import('./client.d.ts').ElementOptions<'button'>} [options] */
const button = (text, action, options = {}) => node("button", { type: "button", on: { click: action }, ...options }, text);

/** @type {WeakMap<HTMLElement, string>} */
const rendered = new WeakMap();
/** @param {import('./client.d.ts').ElementId} id
 * @param {unknown} value
 * @param {() => void} update */
function renderCached(id, value, update) {
	const element = byId(id);
	const signature = serialized(value);
	if (rendered.get(element) === signature) return;
	update();
	rendered.set(element, signature);
}

/** @type {PromptConfig} */
let draftConfig;
/** @type {PromptConfig} */
let savedConfig;
/** @type {PromptSnapshot} */
let nativeSnapshot;
/** @type {EditorState['applied']} */
let lastApplied = null;
let revision = "";
/** @type {RevisionSummary[]} */
let revisions = [];
let loaded = false;
let conflict = false;
/** @type {EditorState | null} */
let remoteState = null;
/** @type {Failure | null} */
let failure = null;
let notice = "";
/** @type {string[]} */
let knownTools = [];
let draftGeneration = 0;
/** @type {DocumentOperation | null} */
let documentOperation = null;
/** @type {PromptConfig[]} */
let undoStack = [];
/** @type {PromptConfig[]} */
let redoStack = [];
let editGroup = "";
let editTime = 0;
/** @satisfies {[{ tab: ElementId; panel: ElementId; render: () => void }, ...{ tab: ElementId; panel: ElementId; render: () => void }[]]} */
const inspectorViews = [
	{ tab: "tab-preview", panel: "panel-preview", render: renderPreview },
	{ tab: "tab-changes", panel: "panel-changes", render: renderDiff },
	{ tab: "tab-sources", panel: "panel-sources", render: renderSources },
	{ tab: "tab-versions", panel: "panel-versions", render: renderVersions },
];
/** @type {(typeof inspectorViews)[number]} */
let inspection = inspectorViews[0];
/** @type {Composition} */
let composition;
let editorKey = "";
let draggedId = "";
/** @type {((value: string) => unknown) | null} */
let dialogAction = null;
/** @type {number[]} */
let matches = [];
/** @type {Map<string, string | undefined>} */
const selections = new Map();

const activeProfile = () => /** @type {PromptProfile} */ (draftConfig.profiles.find((profile) => profile.id === draftConfig.active));
const pendingVariable = () => byId("variable-name").value !== "" || byId("variable-value").value !== "";
const isDirty = () => loaded && (serialized(draftConfig) !== serialized(savedConfig) || pendingVariable());
const currentBlock = () => composition?.blocks.find((block) => block.id === selections.get(draftConfig.active)) ?? composition?.blocks[0] ?? null;
const showsComposition = () => draftConfig.enabled || serialized(draftConfig) !== serialized(savedConfig);
const displayedPrompt = () => byId("prompt-view").value === "sent" ? lastApplied?.prompt ?? "" : showsComposition() ? composition.prompt : nativeSnapshot.defaultPrompt;
/** @param {DocumentTask} task */
const operationIs = (task) => documentOperation?.task === task;

/** @template T
 * @param {DocumentTask} task
 * @param {() => Promise<T>} load
 * @param {(value: T, unchanged: boolean) => void} commit
 * @param {() => unknown} retry
 * @param {string} [id] */
async function runDocumentOperation(task, load, commit, retry, id = "") {
	if (operationIs("Save") || ((task === "Load" || task === "Refresh") && documentOperation)) return;
	const owner = { task, generation: draftGeneration, id };
	const changedMessage = CHANGED_MESSAGES[task] ?? "";
	documentOperation = owner;
	let hadConflict = false;
	render();
	try {
		const value = await load();
		if (documentOperation !== owner) return;
		const unchanged = owner.generation === draftGeneration;
		if (changedMessage && !unchanged) throw new Error(changedMessage);
		commit(value, unchanged);
	} catch (error) {
		if (documentOperation !== owner) return;
		const unchanged = owner.generation === draftGeneration;
		if (task === "Refresh" && !unchanged) return;
		if (task === "Save" && error instanceof RequestError && error.status === 409) {
			conflict = true;
			remoteState = null;
			hadConflict = true;
		}
		reportFailure(task, changedMessage && !unchanged ? new Error(changedMessage) : error, retry);
	} finally {
		if (documentOperation === owner) {
			documentOperation = null;
			render();
			if (hadConflict) void refreshState();
		}
	}
}
function noteDraftChange() { draftGeneration++; }
function clearPendingVariable() {
	if (!pendingVariable()) return;
	byId("variable-name").value = "";
	byId("variable-value").value = "";
	noteDraftChange();
}
const narrowScreen = () => window.matchMedia("(max-width: 620px)").matches;

/** @param {unknown} value */
function redact(value) {
	let message = String(value).replace(/([?&]token=)[^\s&#]+/gi, "$1[redacted]");
	if (authToken) {
		const encoded = new URLSearchParams({ token: authToken }).toString().slice(6);
		for (const secret of [authToken, encodeURIComponent(authToken), encoded]) message = message.split(secret).join("[redacted]");
	}
	return message;
}

class RequestError extends Error {
	/** @param {number} status @param {string} message */
	constructor(status, message) { super(message); this.status = status; }
}

/** @param {string} path @param {RequestInit} [options] @returns {Promise<unknown>} */
async function request(path, options = {}) {
	const url = new URL(path, window.location.origin);
	if (url.origin !== window.location.origin) throw new Error("invalid API origin");
	const headers = authToken ? { Authorization: `Bearer ${authToken}`, ...(options.headers ?? {}) } : options.headers;
	let response;
	try {
		response = await fetch(url.href, { cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer", ...options, headers });
	} catch {
		throw new Error("could not reach the server");
	}
	/** @type {unknown} */
	let body;
	try { body = await response.json(); }
	catch { throw new Error(response.ok ? "invalid server response" : `HTTP ${response.status}: request failed`); }
	if (!response.ok) throw new RequestError(response.status, `HTTP ${response.status}: ${redact(isObject(body) && typeof body.error === "string" ? body.error : "request failed")}`);
	return body;
}

async function readState() {
	const state = await request("/api/state");
	if (!validState(state)) throw new Error("invalid editor state");
	return state;
}

/** @param {Task} task @param {unknown} error @param {(() => unknown) | null} retry */
function reportFailure(task, error, retry) {
	failure = { task, message: `${task} failed · ${redact(error instanceof Error ? error.message : error)}`, retry };
	renderChrome();
}

/** @param {EditorState} state */
function resetDraft(state) {
	draftConfig = copyValue(state.config);
	savedConfig = copyValue(state.config);
	revision = state.revision;
	revisions = state.history;
	nativeSnapshot = state.snapshot;
	lastApplied = state.applied;
	undoStack = [];
	redoStack = [];
	editGroup = "";
	knownTools = [...new Set([...state.snapshot.tools, ...state.config.profiles.flatMap((profile) => profile.disabledTools ?? [])])];
	noteDraftChange();
	conflict = false;
	remoteState = null;
	failure = null;
	loaded = true;
}

async function loadState() {
	if (loaded) return;
	await runDocumentOperation("Load", readState, resetDraft, loadState);
}

async function refreshState() {
	if (!loaded || document.visibilityState !== "visible") return;
	await runDocumentOperation("Refresh", readState, (state) => {
		nativeSnapshot = state.snapshot;
		lastApplied = state.applied;
		revisions = state.history;
		if (state.revision !== revision) {
			if (isDirty() || conflict) { conflict = true; remoteState = state; }
			else resetDraft(state);
		}
		if (failure?.task === "Refresh") failure = null;
	}, refreshState);
}

/** @param {(config: PromptConfig) => void} update @param {string} [group] */
function changeConfig(update, group = "") {
	if (!loaded) return;
	const previous = copyValue(draftConfig);
	update(draftConfig);
	if (serialized(previous) === serialized(draftConfig)) return;
	const now = Date.now();
	if (!group || group !== editGroup || now - editTime > 800) {
		undoStack.push(previous);
		if (undoStack.length > 80) undoStack.shift();
	}
	editGroup = group;
	editTime = now;
	redoStack = [];
	noteDraftChange();
	notice = "";
	render();
}

function undoModel(redo = false) {
	if (!loaded) return;
	const from = redo ? redoStack : undoStack;
	const to = redo ? undoStack : redoStack;
	const next = from.pop();
	if (!next) return;
	to.push(copyValue(draftConfig));
	draftConfig = next;
	noteDraftChange();
	editGroup = "";
	notice = "";
	render();
}

/** @param {PromptProfile} profile */
function materialize(profile) {
	profile.blocks = resolveBlocks(profile, nativeSnapshot).map(({ id, name, source, enabled, text }) => ({ id, name, source, enabled, text }));
	return profile.blocks;
}

/** @param {string} id */
const blockFor = (id) => /** @type {import('./model.ts').PromptBlock} */ (materialize(activeProfile()).find((block) => block.id === id));

/** @param {(block: import('./model.ts').PromptBlock) => void} update @param {string} [group] */
function changeBlock(update, group = "") {
	const selected = currentBlock();
	if (!selected) return;
	changeConfig(() => update(blockFor(selected.id)), group);
}

function addVariable() {
	if (!loaded || !pendingVariable()) return true;
	const name = byId("variable-name").value.trim();
	if (!/^[\w.:-]+$/.test(name)) {
		reportFailure("Variable", new Error("use a name containing letters, numbers, _, ., : or -"), null);
		openOptions();
		byId("variable-name").focus();
		return false;
	}
	const value = byId("variable-value").value;
	clearPendingVariable();
	changeConfig(() => { activeProfile().variables = { ...activeProfile().variables, [name]: value }; });
	return true;
}

async function saveConfig(commitPending = true) {
	if (!loaded || operationIs("Save") || conflict || (commitPending && !addVariable())) return;
	const submitted = copyValue(draftConfig);
	const submittedRevision = revision;
	editGroup = "";
	failure = null;
	notice = "";
	await runDocumentOperation("Save", async () => {
		const result = await request("/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: serialized({ config: submitted, revision: submittedRevision }) });
		if (!validDocument(result)) throw new Error("invalid save response");
		return result;
	}, (result, unchanged) => {
		savedConfig = copyValue(result.config);
		if (unchanged) draftConfig = copyValue(result.config);
		revision = result.revision;
		revisions = result.history;
		notice = submitted.enabled ? "Applied" : "Pi default restored";
	}, saveConfig);
}

async function applyDraft() {
	if (!loaded || operationIs("Save") || conflict || !addVariable()) return;
	changeConfig(() => { draftConfig.enabled = true; });
	if (byId("editor-options").open) closeOptions();
	await saveConfig(false);
}

function keepDraft() {
	if (!remoteState || operationIs("Save")) return;
	documentOperation = null;
	savedConfig = copyValue(remoteState.config);
	revision = remoteState.revision;
	revisions = remoteState.history;
	remoteState = null;
	conflict = false;
	failure = null;
	editGroup = "";
	notice = "Draft retained · apply to replace saved configuration";
	render();
}

async function reloadSaved() {
	if (!loaded) return;
	await runDocumentOperation("Reload", readState, (state) => {
		clearPendingVariable();
		resetDraft(state);
		notice = "Reloaded saved configuration";
	}, reloadSaved);
}

/** @param {Dialog} options @param {(value: string) => unknown} action */
function ask({ title, value, message, confirm = "Create" }, action) {
	const name = byId("dialog-name");
	const messageElement = byId("dialog-message");
	byId("dialog-title").textContent = title;
	name.hidden = value === undefined;
	name.required = value !== undefined;
	name.value = value ?? "";
	messageElement.hidden = !message;
	messageElement.textContent = message ?? "";
	byId("dialog-confirm").textContent = confirm;
	dialogAction = action;
	byId("action-dialog").showModal();
	if (value !== undefined) { name.focus(); name.select(); }
	else byId("dialog-cancel").focus();
}

/** @param {Dialog} options @param {() => unknown} action */
function confirmDirty(options, action) { if (isDirty()) ask(options, action); else action(); }

/** @param {string} id @param {boolean} [focus] */
function selectBlock(id, focus = false) {
	selections.set(draftConfig.active, id);
	if (activeProfile().mode === "raw") switchMode("blocks");
	if (narrowScreen()) byId("app").classList.remove("nav-open");
	syncPaneButtons();
	render();
	if (focus) byId("editor").focus();
}

/** @param {string} id @param {number} delta */
function moveBlock(id, delta) {
	changeConfig(() => {
		const blocks = materialize(activeProfile());
		const index = blocks.findIndex((block) => block.id === id);
		const target = index + delta;
		const moved = blocks[index];
		if (!moved || target < 0 || target >= blocks.length) return;
		blocks.splice(index, 1);
		blocks.splice(target, 0, moved);
	});
}

/** @param {string} id @param {string} target @param {boolean} after */
function dropBlock(id, target, after) {
	if (id === target) return;
	changeConfig(() => {
		const blocks = materialize(activeProfile());
		const from = blocks.findIndex((block) => block.id === id);
		const moved = blocks[from];
		if (!moved) return;
		blocks.splice(from, 1);
		const to = blocks.findIndex((block) => block.id === target);
		blocks.splice(to < 0 ? blocks.length : to + Number(after), 0, moved);
	});
}

/** @param {PromptProfile['mode']} mode */
function switchMode(mode) {
	if (!loaded || activeProfile().mode === mode) return;
	changeConfig(() => {
		const profile = activeProfile();
		if (mode === "raw") {
			profile.raw = compose(profile, nativeSnapshot).prompt;
			profile.interpolate = false;
		}
		profile.mode = mode;
	});
}

function editText() {
	if (!loaded || byId("editor").disabled) return;
	const text = byId("editor").value;
	const key = editorKey;
	if (activeProfile().mode === "raw") changeConfig(() => { activeProfile().raw = text; }, `text:${key}`);
	else changeBlock((block) => { block.text = text; }, `text:${key}`);
	renderCursor();
}

/** @param {number} start @param {number} end @param {string} text
 * @param {{ anchor: number; focus: number }} [selection] */
function replaceRange(start, end, text, selection) {
	const editor = byId("editor");
	if (editor.disabled) return;
	editor.focus();
	editor.setSelectionRange(start, end);
	// insertText keeps the browser's textarea undo history where supported.
	const inserted = typeof document.execCommand === "function" && document.execCommand("insertText", false, text);
	if (!inserted) editor.setRangeText(text, start, end, "end");
	if (selection) editor.setSelectionRange(selection.anchor, selection.focus);
	editText();
	updateFind();
}

function openOptions() {
	if (!loaded) return;
	byId("profile-menu").open = false;
	if (!byId("editor-options").open) byId("editor-options").showModal();
}

function closeOptions() {
	byId("editor-options").close();
	byId("editor-settings").focus();
}

/** @param {string} name */
function insertVariable(name) {
	if (!loaded || byId("editor").disabled) return;
	const editor = byId("editor");
	const start = editor.selectionStart, end = editor.selectionEnd;
	if (byId("editor-options").open) byId("editor-options").close();
	if (!activeProfile().interpolate) changeConfig(() => { activeProfile().interpolate = true; });
	replaceRange(start, end, `{{${name}}}`);
}

function openFind(show = true) {
	byId("find-bar").hidden = !show;
	byId("find-toggle").setAttribute("aria-expanded", String(show));
	if (show) {
		const editor = byId("editor");
		const selection = editor.value.slice(editor.selectionStart, editor.selectionEnd);
		if (selection && !selection.includes("\n")) byId("find").value = selection;
		byId("find").focus();
		byId("find").select();
		updateFind();
	} else byId("editor").focus();
}

function updateFind() {
	const editor = byId("editor");
	matches = literalMatches(editor.value, byId("find").value, byId("find-case").checked);
	const index = matches.indexOf(editor.selectionStart);
	byId("find-count").textContent = matches.length ? `${index < 0 ? "–" : index + 1}/${matches.length}` : "0";
	for (const id of /** @type {const} */ (["find-prev", "find-next", "replace-one", "replace-all"])) byId(id).disabled = !matches.length || editor.disabled;
}

/** @param {1 | -1} direction */
function findNext(direction) {
	updateFind();
	if (!matches.length) return;
	const editor = byId("editor");
	const find = byId("find");
	const cursor = editor.selectionStart;
	let index = matches.indexOf(cursor);
	if (index >= 0) index = (index + direction + matches.length) % matches.length;
	else if (direction > 0) { index = matches.findIndex((position) => position >= cursor); if (index < 0) index = 0; }
	else { index = matches.findLastIndex((position) => position <= cursor); if (index < 0) index = matches.length - 1; }
	const position = /** @type {number} */ (matches[index]);
	editor.focus();
	editor.setSelectionRange(position, position + find.value.length);
	const line = editor.value.slice(0, position).split("\n").length - 1;
	if (!byId("wrap").checked) editor.scrollTop = Math.max(0, line * parseFloat(window.getComputedStyle(editor).lineHeight) - editor.clientHeight / 2);
	syncGutter();
	updateFind();
	renderCursor();
}

/** @param {boolean} all */
function replaceMatch(all) {
	updateFind();
	const first = matches[0];
	if (first === undefined) return;
	const editor = byId("editor");
	const replacement = byId("replace").value;
	const length = byId("find").value.length;
	if (all) {
		let text = editor.value;
		for (const index of [...matches].reverse()) text = text.slice(0, index) + replacement + text.slice(index + length);
		replaceRange(0, editor.value.length, text);
	} else {
		const index = matches.find((position) => position >= editor.selectionStart) ?? first;
		replaceRange(index, index + length, replacement);
		findNext(1);
	}
}

function syncGutter() { byId("line-numbers").style.transform = `translateY(-${byId("editor").scrollTop}px)`; }

function renderCursor() {
	const editor = byId("editor");
	const before = editor.value.slice(0, editor.selectionStart);
	byId("cursor").textContent = `Ln ${before.split("\n").length}, Col ${before.length - before.lastIndexOf("\n")}`;
	const selected = editor.selectionEnd - editor.selectionStart;
	byId("selection-count").textContent = selected ? `${selected.toLocaleString()} selected` : "";
}

function renderChrome() {
	const loading = operationIs("Load");
	const saving = operationIs("Save");
	const errorText = failure?.message ?? "";
	const status = byId("status");
	const optionsError = byId("options-error");
	const save = byId("save");
	const piDefault = byId("pi-default");
	byId("controls").disabled = !loaded;
	byId("app").setAttribute("aria-busy", String(!loaded || saving));
	byId("load-gate").hidden = loaded;
	byId("load-gate").classList.toggle("failed", Boolean(errorText));
	byId("load-status").textContent = errorText || "Loading workspace…";
	byId("load-retry").hidden = !errorText;
	byId("load-retry").disabled = loading;
	const locked = !loaded || saving || conflict;
	save.disabled = locked;
	save.setAttribute("aria-busy", String(saving));
	save.textContent = saving ? "Saving…" : "Apply";
	piDefault.disabled = locked;
	byId("undo").disabled = !loaded || !undoStack.length;
	byId("redo").disabled = !loaded || !redoStack.length;
	byId("profile-delete").disabled = !loaded || draftConfig.profiles.length <= 1;
	byId("conflict").hidden = !conflict;
	byId("keep-draft").disabled = !remoteState || saving;
	byId("reload-remote").disabled = saving;
	const dirty = isDirty();
	const tone = errorText ? "error" : dirty || conflict ? "dirty" : "";
	/** @type {[boolean, string][]} */
	const statuses = [[loading, "Loading…"], [saving, "Saving…"], [conflict, "Revision conflict"], [dirty, "Unsaved"]];
	status.textContent = errorText || (statuses.find(([active]) => active)?.[1] ?? notice);
	status.dataset.tone = tone;
	byId("feedback-bar").hidden = !loaded || !status.textContent;
	optionsError.textContent = failure?.task === "Variable" ? errorText : "";
	optionsError.hidden = !optionsError.textContent;
	byId("retry").hidden = !loaded || !failure?.retry || conflict;
	byId("retry").disabled = documentOperation !== null;
}

function renderProfiles() {
	const select = byId("profile");
	renderCached("profile", draftConfig.profiles.map(({ id, name }) => [id, name]), () => {
		select.replaceChildren(...draftConfig.profiles.map((profile) => node("option", { value: profile.id }, profile.name)));
	});
	select.value = draftConfig.active;
	select.title = draftConfig.enabled ? "Custom prompt active" : "Pi default active";
}

function renderNavigator() {
	const profile = activeProfile();
	const selected = profile.mode === "blocks" ? currentBlock() : null;
	const query = byId("block-search").value.toLowerCase();
	const focused = /** @type {HTMLElement | null} */ (document.activeElement)?.dataset.focus;
	const list = byId("block-list");
	const scroll = list.scrollTop;
	/** @type {HTMLLIElement[]} */
	const rows = [];
	composition.blocks.forEach((block) => {
		if (query && !`${block.name}\n${block.content}\n${block.paths.join("\n")}`.toLowerCase().includes(query)) return;
		const row = node("li", { className: `block-row${selected?.id === block.id ? " selected" : ""}${block.enabled ? "" : " is-off"}`, draggable: true, dataset: { block: block.id } });
		const toggle = node("input", { type: "checkbox", checked: block.enabled, dataset: { focus: `toggle:${block.id}` }, attrs: { "aria-label": `Include ${block.name}` } });
		toggle.addEventListener("change", () => changeConfig(() => { blockFor(block.id).enabled = toggle.checked; }));
		const select = button("", () => selectBlock(block.id), { className: "block-select", dataset: { focus: `select:${block.id}` }, attrs: { "aria-pressed": String(selected?.id === block.id) } });
		select.append(node("span", {}, block.name));
		const state = !block.available && block.live ? "Source unavailable" : block.source !== null && !block.live ? "Edited" : "";
		if (state) select.append(node("span", { className: "block-marker", attrs: { "aria-hidden": "true" } }, "·"));
		select.setAttribute("aria-label", `${block.name}${state ? `, ${state.toLowerCase()}` : ""}${block.enabled ? "" : ", excluded"}`);
		select.title = [block.name, state, ...block.paths, "Alt+↑/↓ to reorder"].filter(Boolean).join("\n");
		row.append(toggle, select);
		row.addEventListener("keydown", (event) => {
			if (event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) { event.preventDefault(); moveBlock(block.id, event.key === "ArrowUp" ? -1 : 1); }
		});
		row.addEventListener("dragstart", (event) => { draggedId = block.id; event.dataTransfer?.setData("text/plain", block.id); if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"; row.classList.add("dragging"); });
		row.addEventListener("dragend", () => { draggedId = ""; row.classList.remove("dragging"); });
		row.addEventListener("dragover", (event) => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "move"; row.classList.add("drop-target"); });
		row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
		row.addEventListener("drop", (event) => { event.preventDefault(); const from = draggedId || event.dataTransfer?.getData("text/plain") || ""; draggedId = ""; const bounds = row.getBoundingClientRect(); dropBlock(from, block.id, event.clientY > bounds.top + bounds.height / 2); });
		rows.push(row);
	});
	list.replaceChildren(...rows); list.scrollTop = scroll;
	if (focused) [...list.querySelectorAll("[data-focus]")].map((element) => /** @type {HTMLElement} */ (element)).find((element) => element.dataset.focus === focused)?.focus();
	byId("no-blocks").hidden = rows.length !== 0;
	byId("include-new").checked = profile.includeNew;
}

function renderEditor() {
	const profile = activeProfile();
	const block = currentBlock();
	const raw = profile.mode === "raw";
	const editor = byId("editor");
	setTabs(["mode-blocks", "mode-raw"], raw ? 1 : 0);
	byId("block-heading").hidden = raw || !block;
	byId("block-controls").hidden = raw || !block;
	byId("raw-heading").hidden = !raw;
	byId("editor-empty").hidden = raw || Boolean(block);
	editor.disabled = !raw && !block;
	const key = `${profile.id}:${raw ? "raw" : block?.id ?? "empty"}`;
	const text = raw ? profile.raw : block?.content ?? "";
	if (editorKey !== key || editor.value !== text) {
		editor.value = text;
		if (editorKey !== key) { editor.scrollTop = 0; editor.setSelectionRange(0, 0); }
	}
	editorKey = key;
	editor.setAttribute("aria-label", raw ? "Full raw prompt" : `${block?.name ?? "Block"} content`);
	if (block) {
		const blockName = byId("block-name");
		if (blockName.value !== block.name) blockName.value = block.name;
		const blockKind = byId("block-kind");
		blockKind.textContent = !block.enabled ? "Excluded" : !block.available && block.live ? "Unavailable" : block.source !== null && !block.live ? "Edited" : "";
		blockKind.hidden = !blockKind.textContent;
		const blockOrigin = byId("block-origin");
		blockOrigin.textContent = block.paths.join(" · ") || (block.source ? block.source : "");
		blockOrigin.title = blockOrigin.textContent;
		byId("block-live").disabled = block.source === null;
		byId("block-live").setAttribute("aria-pressed", String(block.enabled && block.live));
		byId("block-edit").setAttribute("aria-pressed", String(block.enabled && !block.live));
		byId("block-off").setAttribute("aria-pressed", String(!block.enabled));
		byId("block-off").textContent = block.enabled ? "Exclude" : "Include";
		byId("delete-block").hidden = block.source !== null;
		const index = composition.blocks.findIndex((item) => item.id === block.id);
		byId("move-up").disabled = index <= 0;
		byId("move-down").disabled = index >= composition.blocks.length - 1;
	}
	byId("interpolate").checked = profile.interpolate;
	const wrapped = byId("wrap").checked;
	byId("gutter").hidden = !byId("show-lines").checked || wrapped;
	editor.wrap = wrapped ? "soft" : "off";
	const lines = text.split("\n").length;
	byId("line-numbers").textContent = Array.from({ length: lines }, (_, index) => index + 1).join("\n");
	byId("editor-size").textContent = `~${estimateTokens(text).toLocaleString()} tokens · ${text.length.toLocaleString()} chars`;
	syncGutter(); renderCursor(); updateFind();
}

/** @type {Map<string, HTMLInputElement>} */
const variableInputs = new Map();

function renderVariables() {
	const profile = activeProfile();
	const keys = Object.keys(profile.variables);
	renderCached("custom-variables", [profile.id, keys], () => {
		variableInputs.clear();
		byId("custom-variables").replaceChildren(...keys.map((key) => {
			const input = node("input", { type: "text", attrs: { "aria-label": `Value of ${key}` }, on: {
				input: () => changeConfig(() => { activeProfile().variables[key] = input.value; }, `variable:${profile.id}:${key}`),
			} });
			variableInputs.set(key, input);
			return node("div", { className: "variable-row" }, node("code", {}, key), input,
				button("×", () => changeConfig(() => { delete activeProfile().variables[key]; }), { className: "danger", attrs: { "aria-label": `Delete variable ${key}` } }),
			);
		}));
	});
	for (const [key, value] of Object.entries(profile.variables)) {
		const input = variableInputs.get(key);
		if (input && input.value !== value) input.value = value;
	}
	renderCached("variable-chips", [nativeSnapshot.sources.map(({ id, name }) => [id, name]), keys], () => {
		/** @type {[string, string][]} */
		const variables = ["cwd", "model", "provider", "date", "time", "pi"].map((key) => [key, key]);
		for (const source of nativeSnapshot.sources) variables.push([`section:${source.id}`, source.name]);
		for (const key of keys) variables.push([key, key]);
		byId("variable-chips").replaceChildren(...variables.map(([key, label]) => button(`{{${label}}}`, () => insertVariable(key), { title: `Insert {{${key}}}` })));
	});
}

function renderTools() {
	const profile = activeProfile();
	const disabled = new Set(profile.disabledTools ?? []);
	const names = [...new Set([...knownTools, ...nativeSnapshot.tools, ...disabled])];
	knownTools = names;
	renderCached("disabled-tools", [profile.id, names, [...disabled]], () => {
		byId("disabled-tools").replaceChildren(...(names.length ? names.map((name) => {
			const input = node("input", { type: "checkbox", checked: disabled.has(name), dataset: { tool: name }, attrs: { "aria-label": `Disable ${name}` } });
			input.addEventListener("change", () => changeConfig(() => {
				const target = activeProfile();
				const next = new Set(target.disabledTools ?? []);
				if (input.checked) next.add(name); else next.delete(name);
				target.disabledTools = [...next];
			}, `tools:${profile.id}`));
			return node("label", { className: "check-label" }, input, name);
		}) : [node("span", { className: "muted" }, "No tools")]));
	});
}

function renderStats() {
	const prompt = displayedPrompt();
	const stats = { tokens: estimateTokens(prompt), characters: prompt.length, lines: prompt ? prompt.split("\n").length : 0 };
	const windowSize = nativeSnapshot.contextWindow;
	const percent = windowSize > 0 ? stats.tokens / windowSize * 100 : 0;
	byId("token-total").textContent = `~${stats.tokens.toLocaleString()} tokens`;
	byId("context-label").textContent = windowSize > 0 ? `~${percent.toFixed(1)}% / ${windowSize.toLocaleString()}` : "context unknown";
	byId("context-meter").value = Math.min(percent, 100);
	byId("context-meter").classList.toggle("over", percent >= 90);
	byId("context-meter").setAttribute("aria-valuetext", windowSize > 0 ? `Estimated ${percent.toFixed(1)} percent of ${windowSize} context tokens` : "Context window unknown");
	byId("composition-stats").textContent = `${stats.characters.toLocaleString()} chars · ${stats.lines.toLocaleString()} lines`;
	const block = currentBlock();
	byId("contribution").textContent = byId("prompt-view").value !== "sent" && showsComposition() && activeProfile().mode === "blocks" && block ? `${block.enabled ? `~${block.tokens.toLocaleString()}` : "0"} selected · ${stats.tokens && block.enabled ? Math.round(block.tokens / stats.tokens * 100) : 0}%` : "";
}

function renderPreview() {
	const profile = activeProfile();
	const sent = byId("prompt-view").value === "sent";
	const prompt = displayedPrompt();
	byId("view-sent").disabled = !lastApplied;
	byId("prompt-state").textContent = sent ? lastApplied ? "" : "Not sent" : serialized(draftConfig) !== serialized(savedConfig) ? "Draft" : draftConfig.enabled ? "Saved" : "Pi default";
	byId("prompt-state").title = sent ? lastApplied?.at ?? "" : "";
	renderCached("preview-output", prompt, () => {
		byId("preview-output").replaceChildren(node("pre", {
			className: "preview-raw", innerHTML: highlight(prompt),
			attrs: { "aria-label": prompt ? "Complete system prompt" : "Empty system prompt" },
		}));
	});
	const warnings = [];
	if (!sent && showsComposition()) {
		if (composition.unresolved.length) warnings.push(`Unresolved: ${composition.unresolved.map((name) => `{{${name}}}`).join(", ")}`);
		if (composition.missing.length && profile.mode === "blocks") warnings.push(`Missing live sources: ${composition.missing.join(", ")}`);
	}
	byId("composition-warnings").hidden = !warnings.length;
	byId("composition-warnings").textContent = warnings.join(" · ");
}

function renderDiff() {
	const base = byId("diff-base").value;
	if (base === "applied" && !lastApplied) {
		byId("diff-summary").textContent = "";
		byId("diff-output").replaceChildren(node("p", { className: "empty" }, "No prompt has been applied in this session"));
		rendered.delete(byId("diff-output"));
		return;
	}
	const before = base === "applied" && lastApplied ? lastApplied.prompt : nativeSnapshot.defaultPrompt;
	renderCached("diff-output", [base, before, composition.prompt], () => {
		const lines = diffLines(before, composition.prompt);
		const additions = lines.filter((line) => line.type === "add").length;
		const removals = lines.filter((line) => line.type === "remove").length;
		byId("diff-summary").replaceChildren(node("span", { className: "diff-added" }, `+${additions}`), document.createTextNode(" / "), node("span", { className: "diff-removed" }, `−${removals}`));
		let oldLine = 0, newLine = 0;
		const rows = lines.map((line) => node("div", { className: `diff-line ${line.type}` },
			node("span", { className: "line-number" }, line.type === "add" ? "" : ++oldLine),
			node("span", { className: "line-number" }, line.type === "remove" ? "" : ++newLine),
			node("span", { className: "diff-sign" }, DIFF_SIGN[line.type]),
			node("span", { className: "diff-text", innerHTML: highlight(line.text) || " " }),
		));
		if (!additions && !removals) rows.unshift(node("p", { className: "empty" }, "No changes"));
		byId("diff-output").replaceChildren(...rows);
	});
}

/** @param {string} key @param {string} title @param {string} content @param {string} paths
 * @param {Set<string | undefined>} openKeys */
function sourceDetail(key, title, content, paths, openKeys) {
	return node("details", { className: "source-detail", dataset: { key }, open: openKeys.has(key) },
		node("summary", {}, title),
		...(paths ? [node("div", { className: "source-path" }, paths)] : []),
		node("pre", { innerHTML: highlight(content) }),
	);
}

function renderSources() {
	renderCached("source-list", nativeSnapshot, () => {
		const opened = new Set([...byId("source-list").querySelectorAll("details")].filter((detail) => detail.open).map((detail) => detail.dataset.key));
		byId("snapshot-meta").replaceChildren(node("strong", {}, nativeSnapshot.model || "No model"), node("div", {}, nativeSnapshot.provider), node("div", {}, nativeSnapshot.cwd), node("div", { className: "source-path" }, `Captured ${formatTime(nativeSnapshot.capturedAt)}`));
		/** @type {[string, number, HTMLElement[], string][]} */
		const groups = [
			["Native sections", nativeSnapshot.sources.length, nativeSnapshot.sources.map((source) => sourceDetail(`source:${source.id}`, `${source.name} · ${source.kind}`, source.text, source.paths.join("\n"), opened)), ""],
			["Context files", nativeSnapshot.files.length, nativeSnapshot.files.map((file) => sourceDetail(`file:${file.path}`, file.path, file.content, "", opened)), "No context files"],
			["Skills", nativeSnapshot.skills.length, nativeSnapshot.skills.map((skill) => sourceDetail(`skill:${skill.filePath}`, skill.name, skill.description, skill.filePath, opened)), "No skills"],
			["Tools", nativeSnapshot.tools.length, [node("div", { className: "tool-list" }, ...nativeSnapshot.tools.map((tool) => node("code", {}, tool)))], ""],
		];
		byId("source-list").replaceChildren(...groups.map(([title, count, rows, empty]) => node("section", { className: "source-group" },
			node("h3", {}, node("span", {}, title), node("span", { className: "muted" }, count)),
			...(rows.length || !empty ? rows : [node("span", { className: "muted" }, empty)]),
		)));
	});
}

/** @param {string} value */
function formatTime(value) {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** @param {string} id */
async function recoverRevision(id) {
	if (!loaded) return;
	await runDocumentOperation("Recovery", async () => {
		const result = await request(`/api/history?id=${encodeURIComponent(id)}`);
		if (!isObject(result) || !validConfig(result.config)) throw new Error("invalid revision response");
		return result.config;
	}, (recovered) => {
		clearPendingVariable();
		changeConfig(() => { draftConfig = copyValue(recovered); });
		notice = "Revision recovered to draft";
		failure = null;
	}, () => recoverRevision(id), id);
}

function renderVersions() {
	const recovering = documentOperation?.task === "Recovery" ? documentOperation.id : "";
	const saving = operationIs("Save");
	renderCached("version-list", [revisions, recovering, saving], () => {
		const rows = revisions.map((entry) => node("div", { className: "version-row" },
			node("div", {}, node("strong", {}, entry.name), node("time", { dateTime: entry.at }, formatTime(entry.at))),
			button(recovering === entry.id ? "Loading…" : "Recover", () => confirmDirty({ title: "Recover saved revision?", message: "Replace this draft with the saved revision. You can undo this change.", confirm: "Recover" }, () => { void recoverRevision(entry.id); }), { disabled: Boolean(recovering) || saving }),
		));
		byId("version-list").replaceChildren(...(rows.length ? rows : [node("p", { className: "empty" }, "No saved revisions yet")]));
	});
}

function renderInspector() {
	byId("prompt-toolbar").hidden = inspection !== inspectorViews[0];
	setTabs(inspectorViews.map((view) => view.tab), inspectorViews.indexOf(inspection));
	for (const view of inspectorViews) byId(view.panel).hidden = inspection !== view;
	inspection.render();
}

function render() {
	renderChrome();
	if (!loaded) return;
	composition = compose(activeProfile(), nativeSnapshot);
	if (!composition.blocks.some((block) => block.id === selections.get(draftConfig.active))) selections.set(draftConfig.active, composition.blocks[0]?.id);
	renderProfiles(); renderNavigator(); renderEditor(); renderVariables(); renderTools(); renderStats(); renderInspector();
}

/** @param {ElementId[]} ids @param {number} selected */
function setTabs(ids, selected) {
	ids.forEach((id, index) => { byId(id).setAttribute("aria-selected", String(index === selected)); byId(id).tabIndex = index === selected ? 0 : -1; });
}

/** @param {ElementId[]} ids @param {(index: number) => unknown} activate */
function wireTabs(ids, activate) {
	ids.forEach((id, index) => {
		listen(id, "click", () => { if (loaded) activate(index); });
		listen(id, "keydown", (event) => {
			const target = /** @type {Record<string, number>} */ ({ ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: ids.length - 1 })[event.key];
			if (target === undefined) return;
			event.preventDefault(); if (!loaded) return;
			const next = (target + ids.length) % ids.length;
			activate(next); byId(/** @type {ElementId} */ (ids[next])).focus();
		});
	});
}

/** @param {string} filename @param {string} text @param {string} type */
function download(filename, text, type) {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const link = node("a", { href: url, download: filename }); document.body.append(link); link.click(); link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** @param {string} name */
function filename(name) { return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "prompt"; }

async function copyPrompt() {
	try {
		if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable; export the composed prompt instead");
		await navigator.clipboard.writeText(displayedPrompt());
		notice = "Prompt copied"; renderChrome();
	} catch (error) { reportFailure("Copy", error, copyPrompt); }
}

function addBlock() {
	if (!loaded) return;
	ask({ title: "Add section", value: "Untitled section" }, (name) => {
		const id = crypto.randomUUID();
		changeConfig(() => { materialize(activeProfile()).push({ id, name, source: null, enabled: true, text: "" }); selections.set(draftConfig.active, id); });
		byId("editor").focus();
	});
}

/** @param {ElementId} id @param {() => unknown} action */
function profileAction(id, action) {
	listen(id, "click", () => { if (!loaded) return; byId("profile-menu").open = false; action(); });
}

wireTabs(["mode-blocks", "mode-raw"], (index) => {
	switchMode(index ? "raw" : "blocks");
	closeOptions();
	byId("editor").focus();
});
wireTabs(inspectorViews.map((view) => view.tab), (index) => { inspection = /** @type {typeof inspection} */ (inspectorViews[index]); renderInspector(); });
listen("editor", "input", editText);
for (const event of /** @type {const} */ (["click", "keyup", "select"])) listen("editor", event, () => { renderCursor(); if (!byId("find-bar").hidden) updateFind(); });
listen("editor", "scroll", syncGutter);
listen("editor", "keydown", (event) => {
	if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey || byId("editor").disabled) return;
	event.preventDefault();
	const editor = byId("editor");
	const edit = indentationEdit(editor.value, editor.selectionStart, editor.selectionEnd, event.shiftKey);
	replaceRange(edit.start, edit.end, edit.text, edit);
});
listen("block-name", "input", () => changeBlock((block) => { block.name = byId("block-name").value; }, `name:${editorKey}`));
listen("block-live", "click", () => { if (loaded && currentBlock()?.source !== null) changeBlock((block) => { block.text = null; block.enabled = true; }); });
listen("block-edit", "click", () => { if (!loaded) return; const text = currentBlock()?.content ?? ""; changeBlock((block) => { block.text = text; block.enabled = true; }); closeOptions(); byId("editor").focus(); });
listen("block-off", "click", () => changeBlock((block) => { block.enabled = !block.enabled; }));
listen("move-up", "click", () => { const block = currentBlock(); if (block) moveBlock(block.id, -1); });
listen("move-down", "click", () => { const block = currentBlock(); if (block) moveBlock(block.id, 1); });
listen("editor-settings", "click", openOptions);
listen("options-close", "click", closeOptions);
listen("editor-options", "cancel", () => byId("editor-settings").focus());
listen("duplicate-block", "click", () => {
	if (!loaded) return;
	const original = currentBlock();
	if (!original) return;
	const id = crypto.randomUUID();
	changeConfig(() => { const blocks = materialize(activeProfile()); const index = blocks.findIndex((block) => block.id === original.id); blocks.splice(index + 1, 0, { id, name: `${original.name} copy`, source: null, enabled: original.enabled, text: original.content }); selections.set(draftConfig.active, id); });
	closeOptions();
	byId("editor").focus();
});
listen("delete-block", "click", () => {
	if (!loaded) return;
	const block = currentBlock();
	if (!block || block.source !== null) return;
	const id = block.id;
	changeConfig(() => { activeProfile().blocks = materialize(activeProfile()).filter((block) => block.id !== id); });
	closeOptions();
});
listen("add-block", "click", addBlock); listen("empty-add", "click", addBlock);
listen("block-search", "input", () => { if (loaded) renderNavigator(); });
listen("include-new", "change", () => changeConfig(() => {
	// retain currently visible sources when changing how future sources are handled.
	materialize(activeProfile()); activeProfile().includeNew = byId("include-new").checked;
}));
listen("interpolate", "change", () => changeConfig(() => { activeProfile().interpolate = byId("interpolate").checked; }));
for (const [id, other] of /** @type {const} */ ([["wrap", "show-lines"], ["show-lines", "wrap"]])) listen(id, "change", () => {
	if (!loaded) return;
	if (byId(id).checked) byId(other).checked = false;
	renderEditor();
});
listen("profile", "change", () => {
	if (!loaded) return;
	const next = byId("profile").value;
	if (!addVariable()) { renderProfiles(); return; }
	changeConfig(() => { draftConfig.active = next; });
});
listen("variable-add", "click", addVariable);
for (const id of /** @type {const} */ (["variable-name", "variable-value"])) {
	listen(id, "input", () => { noteDraftChange(); renderChrome(); });
	listen(id, "keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); addVariable(); } });
}
listen("find-toggle", "click", () => openFind(byId("find-bar").hidden));
listen("find-close", "click", () => openFind(false));
listen("find", "input", updateFind); listen("find-case", "change", updateFind);
listen("find", "keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); findNext(event.shiftKey ? -1 : 1); } else if (event.key === "Escape") openFind(false); });
listen("find-prev", "click", () => findNext(-1)); listen("find-next", "click", () => findNext(1));
listen("replace-one", "click", () => replaceMatch(false)); listen("replace-all", "click", () => replaceMatch(true));
listen("diff-base", "change", renderDiff);
listen("undo", "click", () => undoModel()); listen("redo", "click", () => undoModel(true));
listen("save", "click", () => { void applyDraft(); });
listen("pi-default", "click", () => { if (!loaded || operationIs("Save") || conflict) return; byId("profile-menu").open = false; changeConfig(() => { draftConfig.enabled = false; }); void saveConfig(false); });
listen("copy-prompt", "click", () => { void copyPrompt(); });
listen("prompt-view", "change", () => { if (loaded) { renderStats(); renderPreview(); } });
listen("load-retry", "click", () => { void loadState(); });
listen("retry", "click", () => { void failure?.retry?.(); });
listen("keep-draft", "click", keepDraft);
listen("reload-remote", "click", () => confirmDirty({ title: "Reload saved configuration?", message: "Discard this draft and load the latest saved configuration.", confirm: "Reload" }, () => { void reloadSaved(); }));
listen("dialog-cancel", "click", () => { byId("action-dialog").close(); dialogAction = null; });
listen("action-dialog", "cancel", () => { dialogAction = null; });
listen("dialog-form", "submit", (event) => {
	event.preventDefault();
	const value = byId("dialog-name").value.trim();
	if (!byId("dialog-name").hidden && !value) { byId("dialog-name").focus(); return; }
	const action = dialogAction; dialogAction = null; byId("action-dialog").close(); action?.(value);
});
profileAction("profile-rename", () => {
	const id = draftConfig.active;
	ask({ title: "Rename profile", value: activeProfile().name, confirm: "Rename" }, (name) => changeConfig(() => { const profile = draftConfig.profiles.find((item) => item.id === id); if (profile) profile.name = name; }));
});
profileAction("profile-new", () => ask({ title: "New profile from Pi", value: "New profile" }, (name) => changeConfig(() => { const profile = createProfile(name, nativeSnapshot); draftConfig.profiles.push(profile); draftConfig.active = profile.id; })));
profileAction("profile-duplicate", () => {
	const original = copyValue(activeProfile());
	ask({ title: "Duplicate profile", value: `${original.name} copy`, confirm: "Duplicate" }, (name) => changeConfig(() => { const profile = cloneProfile(original, name); draftConfig.profiles.push(profile); draftConfig.active = profile.id; }));
});
profileAction("profile-delete", () => {
	const next = draftConfig.profiles.find((profile) => profile.id !== draftConfig.active);
	if (!next) return;
	changeConfig(() => { draftConfig.profiles = draftConfig.profiles.filter((profile) => profile.id !== draftConfig.active); draftConfig.active = next.id; });
});
profileAction("profile-export", () => download(`${filename(activeProfile().name)}.json`, `${JSON.stringify(activeProfile(), null, 2)}\n`, "application/json"));
profileAction("prompt-export", () => download(`${filename(activeProfile().name)}.md`, composition.prompt, "text/markdown;charset=utf-8"));
profileAction("profile-import", () => byId("import-file").click());
listen("import-file", "change", async () => {
	if (!loaded) return;
	const file = byId("import-file").files?.[0];
	if (!file) return;
	try {
		const profiles = importedProfiles(await file.text(), file.name, nativeSnapshot);
		const first = profiles[0];
		if (!first) throw new Error("at least one profile is required");
		changeConfig(() => { draftConfig.profiles.push(...profiles); draftConfig.active = first.id; });
		failure = null;
		notice = `Imported ${profiles.length} ${profiles.length === 1 ? "profile" : "profiles"}`;
	} catch (error) { reportFailure("Import", error, () => byId("import-file").click()); }
	finally { byId("import-file").value = ""; renderChrome(); }
});

listen("toggle-nav", "click", () => {
	byId("app").classList.toggle(narrowScreen() ? "nav-open" : "nav-collapsed");
	syncPaneButtons();
});
function syncPaneButtons() {
	const app = byId("app");
	const navVisible = narrowScreen() ? app.classList.contains("nav-open") : !app.classList.contains("nav-collapsed");
	if (!navVisible && byId("navigator").contains(document.activeElement)) byId("editor").focus();
	byId("navigator").hidden = !navVisible;
	byId("toggle-nav").setAttribute("aria-expanded", String(navVisible));
}
window.addEventListener("resize", syncPaneButtons);
document.addEventListener("click", (event) => { if (!byId("profile-menu").contains(/** @type {Node | null} */ (event.target))) byId("profile-menu").open = false; });
document.addEventListener("keydown", (event) => {
	const modifier = event.ctrlKey || event.metaKey;
	if (modifier && event.key.toLowerCase() === "s") { event.preventDefault(); void applyDraft(); return; }
	if (!loaded || byId("action-dialog").open || byId("editor-options").open) return;
	if (modifier && event.key.toLowerCase() === "f" && byId("composer").contains(document.activeElement)) { event.preventDefault(); openFind(); return; }
	const target = /** @type {HTMLElement | null} */ (event.target ?? document.activeElement);
	const typing = ["TEXTAREA", "INPUT"].includes(target?.tagName ?? "") || target?.isContentEditable;
	if (modifier && !typing && (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y")) {
		event.preventDefault(); undoModel(event.shiftKey || event.key.toLowerCase() === "y");
	}
	if (event.key === "Escape") {
		if (!byId("find-bar").hidden && byId("composer").contains(document.activeElement)) openFind(false);
		byId("app").classList.remove("nav-open"); syncPaneButtons();
	}
});
window.addEventListener("beforeunload", (event) => { if (operationIs("Save") || isDirty()) { event.preventDefault(); event.returnValue = ""; } });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void refreshState(); });
setInterval(() => { void refreshState(); }, 5000);
syncPaneButtons();
void loadState();
