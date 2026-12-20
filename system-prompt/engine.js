// @ts-check

/** @typedef {import('./model.ts').DiffLine} DiffLine */
/** @typedef {import('./model.ts').PromptProfile} PromptProfile */
/** @typedef {import('./model.ts').PromptConfig} PromptConfig */
/** @typedef {import('./model.ts').PromptSnapshot} PromptSnapshot */
/** @typedef {import('./model.ts').PromptDocument} PromptDocument */
/** @typedef {import('./model.ts').EditorState} EditorState */
/** @typedef {"Load" | "Refresh" | "Save" | "Reload" | "Recovery" | "Import" | "Copy" | "Variable"} Task */
/** @typedef {"Load" | "Refresh" | "Save" | "Reload" | "Recovery"} DocumentTask */

export class PromptValidationError extends Error {}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @param {unknown} value @returns {value is unknown[]} */
const list = (value) => Array.isArray(value);
/** @param {string} message @returns {never} */
const invalid = (message) => { throw new PromptValidationError(message); };
/** @param {unknown} value @param {string} field */
const text = (value, field) => typeof value === "string" ? value : invalid(`${field} must be a string`);
/** @param {unknown} value @param {string} field */
const named = (value, field) => typeof value === "string" && value.trim() ? value : invalid(`${field} must be a nonempty string`);
/** @param {unknown} value @param {string} field */
const boolean = (value, field) => typeof value === "boolean" ? value : invalid(`${field} must be a boolean`);
/** @param {readonly unknown[]} items @returns {boolean} */
const unique = (items) => new Set(items).size === items.length;

/** @returns {PromptProfile} */
export function newProfile() {
  return { id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [], includeNew: true, interpolate: false, variables: {}, disabledTools: [] };
}

/** @param {unknown} value @returns {PromptProfile} */
export function parseProfile(value) {
  if (!object(value)) return invalid("invalid profile");
  const id = named(value.id, "profile id");
  const name = named(value.name, "profile name");
  if (value.mode !== "blocks" && value.mode !== "raw") return invalid("profile mode must be blocks or raw");
  if (!list(value.blocks)) return invalid("profile blocks must be an array");
  const blocks = value.blocks.map((entry) => {
    if (!object(entry)) return invalid("invalid prompt block");
    const source = entry.source === null ? null : named(entry.source, "block source");
    const content = entry.text === null && source !== null ? null : text(entry.text, "block text");
    return { id: named(entry.id, "block id"), name: named(entry.name, "block name"), source, enabled: boolean(entry.enabled, "block enabled"), text: content };
  });
  if (!unique(blocks.map((block) => block.id))) return invalid("block ids must be unique within a profile");
  if (!object(value.variables)) return invalid("profile variables must be an object");
  const variables = Object.fromEntries(Object.entries(value.variables).map(([key, entry]) => {
    if (!/^[\w.:-]+$/.test(key)) return invalid(`invalid variable name: ${key}`);
    return [key, text(entry, `variable ${key}`)];
  }));
  if (value.disabledTools !== undefined && !list(value.disabledTools)) return invalid("profile disabledTools must be an array");
  const disabledTools = (value.disabledTools ?? []).map((entry) => named(entry, "disabled tool"));
  if (!unique(disabledTools)) return invalid("disabled tool names must be unique");
  return {
    id, name, mode: value.mode, raw: text(value.raw, "raw prompt"), blocks,
    includeNew: boolean(value.includeNew, "includeNew"), interpolate: boolean(value.interpolate, "interpolate"), variables, disabledTools,
  };
}

/** @param {unknown} value @returns {PromptConfig} */
export function parseConfig(value) {
  if (!object(value) || value.version !== 2) return invalid("expected a version 2 prompt configuration");
  if (!list(value.profiles) || value.profiles.length === 0) return invalid("at least one profile is required");
  const profiles = value.profiles.map(parseProfile);
  if (!unique(profiles.map((profile) => profile.id))) return invalid("profile ids must be unique");
  const active = named(value.active, "active profile");
  if (!profiles.some((profile) => profile.id === active)) return invalid("active profile does not exist");
  return { version: 2, enabled: boolean(value.enabled, "enabled"), active, profiles };
}

/** @param {unknown} section @returns {PromptConfig} */
export function migrateConfig(section) {
  if (!object(section)) return invalid("invalid system-prompt configuration");
  if (section.version !== undefined) return parseConfig(section);
  const enabled = boolean(section.enabled ?? false, "enabled");
  const profile = newProfile();
  if (section.prompt !== undefined && section.prompt !== null) {
    profile.mode = "raw";
    profile.raw = text(section.prompt, "prompt");
  } else if (enabled) return invalid("an enabled legacy configuration requires prompt text");
  return { version: 2, enabled, active: profile.id, profiles: [profile] };
}

/** @param {string} text */
export function estimateTokens(text) {
  return Math.ceil(text.length / 3.5);
}

/** @param {import('./model.ts').PromptProfile} profile
 * @param {import('./model.ts').PromptSnapshot} snapshot */
export function resolveBlocks(profile, snapshot) {
  const sources = new Map(snapshot.sources.map((source) => [source.id, source]));
  const used = new Set(profile.blocks.map((block) => block.source));
  const blocks = [...profile.blocks];
  const ids = new Set(blocks.map((block) => block.id));
  if (profile.includeNew) {
    for (const source of snapshot.sources) {
      if (used.has(source.id)) continue;
      let id = `native:${source.id}`;
      while (ids.has(id)) id += ":new";
      ids.add(id);
      blocks.push({ id, name: source.name, source: source.id, enabled: true, text: null });
    }
  }
  return blocks.map((block) => {
    const source = block.source === null ? undefined : sources.get(block.source);
    return { ...block, content: block.text ?? source?.text ?? "", live: block.text === null, available: block.source === null || !!source, kind: source?.kind ?? "custom", paths: source?.paths ?? [] };
  });
}

/** @param {import('./model.ts').PromptProfile} profile
 * @param {import('./model.ts').PromptSnapshot} snapshot */
export function compose(profile, snapshot) {
  /** @type {Record<string, string>} */
  const values = { ...snapshot.variables, pi: snapshot.defaultPrompt };
  for (const source of snapshot.sources) values[`section:${source.id}`] = source.text;
  Object.assign(values, profile.variables);
  /** @type {Set<string>} */
  const unresolved = new Set();
  // Intentionally stricter than the flex template helper: namespaced keys only, no fallback syntax,
  // and unknown placeholders are preserved so warning diagnostics can point at them.
  /** @param {string} text */
  const expand = (text, collect = true) => !profile.interpolate ? text : text.replace(/\{\{\s*([\w.:-]+)\s*\}\}/g, (match, /** @type {string} */ key) => {
    if (Object.hasOwn(values, key)) return /** @type {string} */ (values[key]);
    if (collect) unresolved.add(key);
    return match;
  });
  const blocks = resolveBlocks(profile, snapshot).map((block) => {
    const rendered = block.live ? block.content : expand(block.content, profile.mode === "blocks" && block.enabled);
    return { ...block, rendered, tokens: estimateTokens(rendered) };
  });
  const prompt = profile.mode === "raw" ? expand(profile.raw) : blocks.filter((block) => block.enabled && block.rendered !== "").map((block) => block.rendered).join("\n\n");
  return {
    prompt, blocks, unresolved: [...unresolved],
    missing: profile.mode === "raw" ? [] : blocks.filter((block) => block.enabled && block.live && !block.available).map((block) => block.name),
    stats: { tokens: estimateTokens(prompt), characters: prompt.length, lines: prompt ? prompt.split("\n").length : 0, enabled: blocks.filter((block) => block.enabled).length, total: blocks.length },
  };
}

const HTML_ENTITIES = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"]]);

/** @param {string} value */
export function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => HTML_ENTITIES.get(character) ?? character);
}

/** @param {string} text */
export function highlight(text) {
  return text.split("\n").map((line) => {
    const escaped = escapeHtml(line);
    if (/^#{1,6}\s/.test(line)) return `<span class="syntax-heading">${escaped}</span>`;
    return escaped.replace(/(&lt;\/?[\w-]+(?:\s[^&]*?)?&gt;)|(\{\{[^{}\n]+\}\})|(`[^`\n]+`)/g, (match, /** @type {string | undefined} */ tag, /** @type {string | undefined} */ variable) => `<span class="${tag ? "syntax-tag" : variable ? "syntax-variable" : "syntax-code"}">${match}</span>`);
  }).join("\n");
}

/** @param {string} before
 * @param {string} after
 * @returns {DiffLine[]} */
export function diffLines(before, after) {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  /** @type {DiffLine[]} */
  const result = a.slice(0, start).map((text) => ({ type: "same", text }));
  const n = endA - start, m = endB - start;
  // bound work for unrelated large prompts; common prefixes and suffixes still survive.
  if (n * m <= 1_000_000) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    // indexes stay within the allocated matrix and trimmed line ranges.
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      const here = i * width + j, below = here + width;
      table[here] = a[start + i] === b[start + j]
        ? /** @type {number} */ (table[below + 1]) + 1
        : Math.max(/** @type {number} */ (table[below]), /** @type {number} */ (table[here + 1]));
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { result.push({ type: "same", text: /** @type {string} */ (a[start + i++]) }); j++; }
      else if (i < n && (j === m || /** @type {number} */ (table[(i + 1) * width + j]) >= /** @type {number} */ (table[i * width + j + 1]))) result.push({ type: "remove", text: /** @type {string} */ (a[start + i++]) });
      else result.push({ type: "add", text: /** @type {string} */ (b[start + j++]) });
    }
  } else {
    for (let i = start; i < endA; i++) result.push({ type: "remove", text: /** @type {string} */ (a[i]) });
    for (let i = start; i < endB; i++) result.push({ type: "add", text: /** @type {string} */ (b[i]) });
  }
  for (let i = endA; i < a.length; i++) result.push({ type: "same", text: /** @type {string} */ (a[i]) });
  return result;
}

/** @param {unknown} value */
const serializedValue = (value) => JSON.stringify(value);
/** @template T @param {T} value @returns {T} */
const copyValue = (value) => structuredClone(value);

export class RequestError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

export class PromptDocumentModel {
  /** @param {() => number} [clock] */
  constructor(clock = () => Date.now()) {
    this.clock = clock;
    /** @type {PromptConfig | null} */
    this._draft = null;
    /** @type {PromptConfig | null} */
    this._saved = null;
    /** @type {PromptSnapshot | null} */
    this._snapshot = null;
    /** @type {EditorState["applied"]} */
    this.applied = null;
    this.revision = "";
    /** @type {import('./model.ts').RevisionSummary[]} */
    this.history = [];
    this.loaded = false;
    this.conflict = false;
    /** @type {EditorState | null} */
    this.remote = null;
    /** @type {PromptConfig[]} */
    this.undoStack = [];
    /** @type {PromptConfig[]} */
    this.redoStack = [];
    this.editGroup = "";
    this.editTime = 0;
    this.draftGeneration = 0;
    this.pendingVariable = { name: "", value: "" };
    /** @type {string[]} */
    this.knownTools = [];
  }

  get draft() {
    if (!this._draft) throw new Error("document is not loaded");
    return this._draft;
  }

  get saved() {
    if (!this._saved) throw new Error("document is not loaded");
    return this._saved;
  }

  get snapshot() {
    if (!this._snapshot) throw new Error("document is not loaded");
    return this._snapshot;
  }

  hasPendingVariable() {
    return this.pendingVariable.name !== "" || this.pendingVariable.value !== "";
  }

  /** @param {string} name @param {string} value */
  setPendingVariable(name, value) {
    if (this.pendingVariable.name === name && this.pendingVariable.value === value) return;
    this.pendingVariable = { name, value };
    this.noteDraftChange();
  }

  clearPendingVariable() {
    if (!this.hasPendingVariable()) return false;
    this.pendingVariable = { name: "", value: "" };
    this.noteDraftChange();
    return true;
  }

  noteDraftChange() {
    this.draftGeneration++;
  }

  isDirty() {
    if (!this.loaded || !this._draft || !this._saved) return false;
    return serializedValue(this._draft) !== serializedValue(this._saved) || this.hasPendingVariable();
  }

  documentChanged() {
    return this.loaded && this._draft !== null && this._saved !== null && serializedValue(this._draft) !== serializedValue(this._saved);
  }

  /** @param {EditorState} state */
  reset(state) {
    this._draft = copyValue(state.config);
    this._saved = copyValue(state.config);
    this.revision = state.revision;
    this.history = state.history;
    this._snapshot = state.snapshot;
    this.applied = state.applied;
    this.undoStack = [];
    this.redoStack = [];
    this.editGroup = "";
    this.editTime = 0;
    this.knownTools = [...new Set([...state.snapshot.tools, ...state.config.profiles.flatMap((profile) => profile.disabledTools ?? [])])];
    this.noteDraftChange();
    this.conflict = false;
    this.remote = null;
    this.loaded = true;
  }

  /** @param {EditorState} state */
  applyRefresh(state) {
    this._snapshot = state.snapshot;
    this.applied = state.applied;
    this.history = state.history;
    if (state.revision !== this.revision) {
      if (this.isDirty() || this.conflict) {
        this.conflict = true;
        this.remote = state;
      } else {
        this.reset(state);
      }
    }
  }

  /** @param {PromptDocument} result @param {boolean} unchanged */
  applySave(result, unchanged) {
    this._saved = copyValue(result.config);
    if (unchanged) this._draft = copyValue(result.config);
    this.revision = result.revision;
    this.history = result.history;
  }

  keepDraft() {
    if (!this.remote) return false;
    this._saved = copyValue(this.remote.config);
    this.revision = this.remote.revision;
    this.history = this.remote.history;
    this.remote = null;
    this.conflict = false;
    this.editGroup = "";
    return true;
  }

  /** @param {PromptConfig} previous @param {string} group */
  recordHistory(previous, group) {
    const now = this.clock();
    if (!group || group !== this.editGroup || now - this.editTime > 800) {
      this.undoStack.push(previous);
      if (this.undoStack.length > 80) this.undoStack.shift();
    }
    this.editGroup = group;
    this.editTime = now;
    this.redoStack = [];
    this.noteDraftChange();
  }

  /** @param {(config: PromptConfig) => void} update @param {string} [group] */
  mutate(update, group = "") {
    if (!this.loaded || !this._draft) return false;
    const previous = copyValue(this._draft);
    update(this._draft);
    if (serializedValue(previous) === serializedValue(this._draft)) return false;
    this.recordHistory(previous, group);
    return true;
  }

  /** @param {PromptConfig} next @param {string} [group] */
  replaceDraft(next, group = "") {
    if (!this.loaded || !this._draft) return false;
    const previous = copyValue(this._draft);
    this._draft = copyValue(next);
    if (serializedValue(previous) === serializedValue(this._draft)) return false;
    this.recordHistory(previous, group);
    return true;
  }

  /** @param {boolean} [redo] */
  undo(redo = false) {
    if (!this.loaded || !this._draft) return false;
    const from = redo ? this.redoStack : this.undoStack;
    const to = redo ? this.undoStack : this.redoStack;
    const next = from.pop();
    if (!next) return false;
    to.push(copyValue(this._draft));
    this._draft = next;
    this.noteDraftChange();
    this.editGroup = "";
    return true;
  }
}

/** @typedef {object} DocumentTransport
 * @property {() => Promise<EditorState>} state
 * @property {(submitted: { config: PromptConfig; revision: string }) => Promise<PromptDocument>} save
 * @property {(id: string) => Promise<PromptConfig>} history
 */

/** @typedef {{ task: Task; message: string; retry: (() => unknown) | null }} DocumentFailure */

const CHANGED_MESSAGES = /** @type {Partial<Record<DocumentTask, string>>} */ ({
  Reload: "draft changed during reload; try again",
  Recovery: "draft changed while loading revision; recover again",
});

export class DocumentOperations {
  /**
   * @param {object} options
   * @param {PromptDocumentModel} options.model
   * @param {DocumentTransport} options.transport
   * @param {(error: unknown) => string} [options.describeError]
   * @param {() => void} [options.onChange]
   */
  constructor(options) {
    this.model = options.model;
    this.transport = options.transport;
    this.describeError = options.describeError ?? ((error) => error instanceof Error ? error.message : String(error));
    this.onChange = options.onChange ?? (() => {});
    /** @type {DocumentFailure | null} */
    this.failure = null;
    this.notice = "";
    /** @type {{ task: DocumentTask; generation: number; id: string } | null} */
    this.operation = null;
  }

  /** @param {DocumentTask} task */
  operationIs(task) {
    return this.operation?.task === task;
  }

  /** @param {Task} task @param {unknown} error @param {(() => unknown) | null} [retry] */
  reportFailure(task, error, retry = null) {
    this.failure = { task, message: `${task} failed · ${this.describeError(error)}`, retry };
    this.onChange();
  }

  /**
   * @template T
   * @param {DocumentTask} task
   * @param {() => Promise<T>} load
   * @param {(value: T, unchanged: boolean) => void} commit
   * @param {() => unknown} retry
   * @param {string} [id]
   */
  async run(task, load, commit, retry, id = "") {
    if (this.operationIs("Save") || ((task === "Load" || task === "Refresh") && this.operation)) return;
    const owner = { task, generation: this.model.draftGeneration, id };
    const changedMessage = CHANGED_MESSAGES[task] ?? "";
    this.operation = owner;
    let hadConflict = false;
    this.onChange();
    try {
      const value = await load();
      if (this.operation !== owner) return;
      const unchanged = owner.generation === this.model.draftGeneration;
      if (changedMessage && !unchanged) throw new Error(changedMessage);
      commit(value, unchanged);
    } catch (error) {
      if (this.operation !== owner) return;
      const unchanged = owner.generation === this.model.draftGeneration;
      if (task === "Refresh" && !unchanged) return;
      if (task === "Save" && error instanceof RequestError && error.status === 409) {
        this.model.conflict = true;
        this.model.remote = null;
        hadConflict = true;
      }
      this.reportFailure(task, changedMessage && !unchanged ? new Error(changedMessage) : error, retry);
    } finally {
      if (this.operation === owner) {
        this.operation = null;
        this.onChange();
        if (hadConflict) void this.refresh();
      }
    }
  }

  async load() {
    if (this.model.loaded) return;
    await this.run("Load", () => this.transport.state(), (state) => {
      this.model.reset(state);
      this.failure = null;
    }, () => this.load());
  }

  async refresh() {
    if (!this.model.loaded) return;
    await this.run("Refresh", () => this.transport.state(), (state) => {
      this.model.applyRefresh(state);
      if (this.failure?.task === "Refresh") this.failure = null;
    }, () => this.refresh());
  }

  async save() {
    if (!this.model.loaded || this.operationIs("Save") || this.model.conflict) return;
    const submitted = copyValue(this.model.draft);
    const submittedRevision = this.model.revision;
    this.model.editGroup = "";
    this.failure = null;
    this.notice = "";
    await this.run("Save", () => this.transport.save({ config: submitted, revision: submittedRevision }), (result, unchanged) => {
      this.model.applySave(result, unchanged);
      this.notice = submitted.enabled ? "Applied" : "Pi default restored";
    }, () => this.save());
  }

  async reload() {
    if (!this.model.loaded) return;
    await this.run("Reload", () => this.transport.state(), (state) => {
      this.model.clearPendingVariable();
      this.model.reset(state);
      this.notice = "Reloaded saved configuration";
      this.failure = null;
    }, () => this.reload());
  }

  /** @param {string} id */
  async recover(id) {
    if (!this.model.loaded) return;
    await this.run("Recovery", () => this.transport.history(id), (recovered) => {
      this.model.clearPendingVariable();
      this.model.replaceDraft(copyValue(recovered));
      this.notice = "Revision recovered to draft";
      this.failure = null;
    }, () => this.recover(id), id);
  }

  keepDraft() {
    if (!this.model.remote || this.operationIs("Save")) return false;
    this.operation = null;
    this.model.keepDraft();
    this.failure = null;
    this.notice = "Draft retained · apply to replace saved configuration";
    this.onChange();
    return true;
  }
}
