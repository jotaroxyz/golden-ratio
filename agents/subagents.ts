import {
  existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AssistantMessage, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type BuildSystemPromptOptions, type ExtensionAPI, type ExtensionContext,
  type InlineExtension, type Skill,
} from "@earendil-works/pi-coding-agent";
import { readSectionSnapshotSync } from "../config.ts";
import { atomicWriteFileSync } from "../fs.ts";
import { hostAuthPath, hostModelsPath, subagentDir } from "../paths.ts";
import {
  ASSISTANT_ROLE, CHILD_STATE, WAKE, childIndexOf, customEntryOf, entryTimestamp, isChildState,
  isMessageEntry, type ChildIndex, type ChildState,
} from "../session.ts";
import { usePromptPipeline } from "../prompt.ts";
import { isRecord } from "../util.ts";
import { parseCapabilities, parsePersona, type Persona } from "./personas.ts";
import { isOwnExtension, personaToolSelection, subagentComposition, type SubagentComposition } from "./policy.ts";

export { CHILD_STATE };
export type { ChildState };
export interface Child extends ChildState {
  manager: SessionManager;
  session?: AgentSession;
  streaming?: AssistantMessage;
  extensionErrors?: string[];
  run?: {
    result: Promise<ChildResult>;
    cancel: () => Promise<void>;
  };
  revision: number;
}

type RunOutcome = { output: string } & (
  | { status: "done" | "interrupted" }
  | { status: "error"; error: string }
);
type RunAttempt = { outcome: RunOutcome; retryable: boolean; taskSent: boolean };

export interface ChildResult {
  id: string;
  persona: string;
  status: ChildState["status"];
  output: string;
  sessionFile: string;
}

export interface Task {
  id: string;
  persona?: string;
  task?: string;
}

interface ParentComposition {
  extensionPaths?: string[];
  builtinExtensions?: InlineExtension[];
  inlineExtensions?: InlineExtension[];
  promptPaths?: string[];
  skills?: Skill[];
  contextFiles?: { path: string; content: string }[];
  systemPrompt?: string;
  appendSystemPrompt?: string[];
  projectTrusted?: boolean;
  allowedTools?: string[];
  activeTools?: string[];
}

type AssistantPart =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

const RETRY_BASE_DELAY_MS = 50;
const RETRY_MAX_DELAY_MS = 1000;
const CHILD_ID_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?$/;
const BUILTIN_FACTORY_NAMES = new Set(["codemode", "tool-search", "mcp"]);

function attempt<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch {
    return undefined;
  }
}

function builtinExtension(name: string): InlineExtension | undefined {
  switch (name) {
    case "codemode":
      return { name, factory: createCodemodeExtension(), builtin: true, replaceable: true };
    case "tool-search":
      return { name, factory: createToolSearchExtension(), builtin: true, replaceable: true };
    case "mcp":
      return { name, factory: createMcpExtension(), builtin: true, replaceable: true };
    default:
      return undefined;
  }
}

function promptOptionsOf(value: unknown): BuildSystemPromptOptions | undefined {
  if (!isRecord(value)) return undefined;
  const getter = value.getSystemPromptOptions;
  if (typeof getter !== "function") return undefined;
  const result = attempt(() => (getter as (this: unknown) => unknown).call(value));
  return isRecord(result) ? result as unknown as BuildSystemPromptOptions : undefined;
}

function pathKey(path: string): string {
  const resolved = resolve(path);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch { /* missing paths are compared by their resolved location */ }
  if (process.platform !== "win32") return canonical;
  const stripped = canonical
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/i, "")
    .replace(/^\\.\\/i, "");
  return stripped.replaceAll("\\", "/").toLowerCase();
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function containedSessionPath(parentId: string, storedPath: string): { file: string; directory: string } | undefined {
  if (!storedPath || storedPath.includes("\0") || !isAbsolute(storedPath)) return undefined;
  const directory = resolve(subagentDir(parentId));
  const file = resolve(storedPath);
  if (!samePath(dirname(file), directory)) return undefined;
  const rel = relative(directory, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) return undefined;
  if (!existsSync(directory)) return { file, directory };
  let canonicalDirectory: string;
  try {
    canonicalDirectory = realpathSync.native(directory);
  } catch {
    return undefined;
  }
  if (!samePath(dirname(file), canonicalDirectory)) return undefined;
  if (existsSync(file)) {
    let info;
    try {
      info = lstatSync(file);
    } catch {
      return undefined;
    }
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    try {
      if (!samePath(dirname(realpathSync.native(file)), canonicalDirectory)) return undefined;
    } catch {
      return undefined;
    }
  }
  return { file, directory };
}

function sessionFileForId(file: string, id: string): boolean {
  return basename(file).endsWith(`_${id}.jsonl`);
}

function quarantineFile(file: string): void {
  const base = `${file}.corrupt`;
  let target = base;
  for (let index = 1; existsSync(target); index++) target = `${base}-${index}`;
  renameSync(file, target);
}

function agentsDirectory(): string {
  let directory: string | undefined;
  try {
    directory = readSectionSnapshotSync("agents").value.directory;
  } catch { /* The config section may not be registered in isolated unit tests. */ }
  if (!directory) return join(getAgentDir(), "agents");
  if (directory === "~") return homedir();
  if (/^~[\\/]/.test(directory)) return resolve(homedir(), directory.slice(2));
  return isAbsolute(directory) ? directory : resolve(getAgentDir(), directory);
}

function installedChildPersonas(): Map<string, Persona> {
  const directory = agentsDirectory();
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return new Map();
  }
  const personas = new Map<string, Persona>();
  const files = entries
    .filter((entry) => /\.md$/i.test(entry.name) && (entry.isFile() || entry.isSymbolicLink()))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const file of files) {
    try {
      const name = basename(file.name, file.name.slice(-3));
      const persona = parsePersona(name, readFileSync(join(directory, file.name), "utf8"));
      if (persona.mode === "agent" || personas.has(persona.name)) continue;
      personas.set(persona.name, persona);
    } catch { /* Unreadable or malformed installed personas cannot authorize a restored child. */ }
  }
  return personas;
}

function restoredChildPersona(stored: unknown, installed: Map<string, Persona>): Persona | undefined {
  if (!isRecord(stored) || typeof stored.name !== "string") return undefined;
  if (installed.size > 0) {
    const persona = installed.get(stored.name);
    return persona && persona.mode !== "agent" ? persona : undefined;
  }
  if (stored.mode !== "subagent" && stored.mode !== "all") return undefined;
  const tools = stored.tools;
  const bash = stored.bash;
  if (tools !== null && (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string"))) return undefined;
  if (bash !== null && (!Array.isArray(bash) || !bash.every((command) => typeof command === "string"))) return undefined;
  if (bash !== null && (!tools || !tools.includes("bash"))) return undefined;
  const capabilities = tools === null
    ? { tools: null, bash: null }
    : tools.length === 0
      ? { tools: [], bash: null }
      : (() => {
          const source = tools.map((tool) => tool === "bash" && bash !== null ? `bash(${bash.join(" ")})` : tool).join(" ");
          try { return parseCapabilities(source); } catch { return undefined; }
        })();
  if (!capabilities) return undefined;
  return {
    name: stored.name,
    description: typeof stored.description === "string" ? stored.description : "",
    mode: stored.mode,
    prompt: typeof stored.prompt === "string" ? stored.prompt : "",
    ...capabilities,
  };
}

class HostCredentials implements CredentialStore {
  private data: Record<string, Credential>;
  private tail: Promise<void> = Promise.resolve();

  constructor(private path: string) {
    this.data = readHostCredentials(path);
  }

  private persist(): void {
    atomicWriteFileSync(this.path, JSON.stringify(this.data, null, 2));
  }

  read(providerId: string): Promise<Credential | undefined> {
    return Promise.resolve(this.data[providerId]);
  }

  list(): Promise<readonly CredentialInfo[]> {
    return Promise.resolve(Object.entries(this.data).map(([providerId, credential]) => ({ providerId, type: credential.type })));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const run = this.tail.then(async () => {
      const current = this.data[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      this.data = { ...this.data, [providerId]: next };
      this.persist();
      return next;
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  delete(providerId: string): Promise<void> {
    const run = this.tail.then(() => {
      const next = { ...this.data };
      delete next[providerId];
      this.data = next;
      this.persist();
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
}

function readHostCredentials(path: string): Record<string, Credential> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) return {};
    const credentials: Record<string, Credential> = {};
    for (const [providerId, credential] of Object.entries(parsed)) {
      if (!isRecord(credential)) continue;
      if (credential.type !== "api_key" && credential.type !== "oauth") continue;
      credentials[providerId] = credential as unknown as Credential;
    }
    return credentials;
  } catch {
    return {};
  }
}

function modelRuntimeFromRegistry(registry: unknown): ModelRuntime | undefined {
  if (!isRecord(registry)) return undefined;
  const runtime = (registry as { runtime?: unknown }).runtime;
  if (!isRecord(runtime)) return undefined;
  const required = ["getModel", "getAuth", "streamSimple", "registerProvider", "registerNativeProvider", "resolveModel"];
  return required.every((method) => typeof runtime[method] === "function") ? runtime as unknown as ModelRuntime : undefined;
}

function extensionPathFromInfo(info: unknown, cwd: string): string | undefined {
  if (!isRecord(info) || typeof info.path !== "string") return undefined;
  const path = info.path;
  const baseDir = typeof info.baseDir === "string" ? info.baseDir : undefined;
  return isAbsolute(path) ? path : resolve(baseDir ?? cwd, path);
}

function extensionInfoFromInfo(
  info: unknown, cwd: string, paths: Set<string>, builtins: Set<string>,
): void {
  if (!isRecord(info) || typeof info.path !== "string") return;
  const path = info.path;
  if (path.startsWith("builtin:")) {
    const name = path.slice("builtin:".length);
    if (BUILTIN_FACTORY_NAMES.has(name)) builtins.add(name);
    return;
  }
  if (path.startsWith("<")) return;
  const baseDir = typeof info.baseDir === "string" ? info.baseDir : undefined;
  if (isOwnExtension(path, baseDir === undefined ? { path } : { path, baseDir })) return;
  paths.add(extensionPathFromInfo(info, cwd)!);
}

interface InlineObservation {
  tools: Set<string>;
  commands: Set<string>;
}

function inlineExtension(path: string, observed: InlineObservation): InlineExtension | undefined {
  if (!path.startsWith("<inline:") || !path.endsWith(">")) return undefined;
  const name = path.slice("<inline:".length, -1);
  if (!name) return undefined;
  const factory = observed.tools.has("codemode")
    ? createCodemodeExtension()
    : observed.tools.has("tool_search")
      ? createToolSearchExtension()
      : observed.commands.has("mcp")
        ? createMcpExtension()
        : () => {};
  return { name, factory };
}

function readHostCall(value: unknown, method: string): unknown {
  if (!isRecord(value)) return undefined;
  const fn = value[method];
  if (typeof fn !== "function") return undefined;
  return attempt(() => (fn as (this: unknown) => unknown).call(value));
}

function cloneSkills(skills: readonly Skill[]): Skill[] {
  return skills.map((skill) => ({ ...skill, sourceInfo: { ...skill.sourceInfo } }));
}

function isAssistantPart(part: unknown): part is AssistantPart {
  if (!isRecord(part)) return false;
  if (part.type === "text") return typeof part.text === "string";
  if (part.type === "toolCall") {
    return typeof part.id === "string" && typeof part.name === "string" && isRecord(part.arguments);
  }
  return false;
}

function assistantOutput(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) return "";
  const texts: string[] = [];
  for (const part of message.content) {
    if (isAssistantPart(part) && part.type === "text") texts.push(part.text);
  }
  return texts.join("\n");
}

function assistantHasToolCall(message: unknown): boolean {
  if (!isRecord(message) || !Array.isArray(message.content)) return false;
  for (const part of message.content) {
    if (isAssistantPart(part) && part.type === "toolCall") return true;
  }
  return false;
}

function waitForRetry(delayMs: number, signal: AbortSignal, closing: () => boolean): Promise<boolean> {
  if (signal.aborted || closing()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(!closing() && !signal.aborted), delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function elapsedTime(child: Pick<ChildState, "elapsedMs" | "startedAt" | "finishedAt">, now = Date.now()): number {
  return (child.elapsedMs ?? 0) + (child.startedAt === undefined ? 0 : Math.max(0, (child.finishedAt ?? now) - child.startedAt));
}

export class Subagents {
  private children = new Map<string, Child>();
  private listeners = new Set<() => void>();
  private runtimePromise?: Promise<ModelRuntime>;
  private fallbackRuntime?: ModelRuntime;
  private runtimeTail: Promise<void> = Promise.resolve();
  private providers = new Map<string, { native: unknown; config: unknown }>();
  private authKeys = new Map<string, string>();
  private retired = new WeakSet<Child>();
  private closing = false;
  private parentPromptOptions?: BuildSystemPromptOptions;
  private composition?: { manager: unknown; sessionId: unknown; cwd: string | undefined; value: ParentComposition };

  constructor(
    private pi: ExtensionAPI,
    private context: () => ExtensionContext,
    private autoResume: () => boolean = () => false,
  ) {
    const on = (pi as unknown as { on?: unknown }).on;
    if (typeof on === "function") {
      (on as (this: unknown, event: string, handler: (event: unknown) => void) => unknown).call(pi, "before_agent_start", (event) => {
        this.composition = undefined;
        if (!isRecord(event) || !isRecord(event.systemPromptOptions)) return;
        this.parentPromptOptions = event.systemPromptOptions as unknown as BuildSystemPromptOptions;
      });
    }
  }

  list(): Child[] { return [...this.children.values()]; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) try { listener(); } catch { /* a window listener must not block state updates. */ }
  }

  private changed(child: Child): void {
    child.revision++;
    this.notify();
  }

  private save(child: Child): void {
    const data: Record<string, unknown> = Object.fromEntries(
      ["id", "parentId", "persona", "sessionFile", "status", "error", "elapsedMs", "startedAt", "finishedAt", "lastToolAt"]
        .map((field) => [field, child[field as keyof ChildState]]),
    );
    if (child.status !== "error") delete data.error;
    child.manager.appendCustomEntry(CHILD_STATE, data);
    this.changed(child);
  }

  private async getFallbackRuntime(): Promise<ModelRuntime> {
    if (this.fallbackRuntime) return this.fallbackRuntime;
    this.runtimePromise ??= ModelRuntime.create({
      credentials: new HostCredentials(hostAuthPath()), modelsPath: hostModelsPath(), refreshOnCreate: false,
    }).then((runtime) => {
      this.fallbackRuntime = runtime;
      return runtime;
    }, (error: unknown) => {
      this.runtimePromise = undefined;
      throw error;
    });
    return this.runtimePromise;
  }

  private readProviderRegistry(registry: unknown): { ids: string[]; current: Map<string, { native: unknown; config: unknown }> } {
    const record = isRecord(registry) ? registry : {};
    const rawIds = typeof record.getRegisteredProviderIds === "function"
      ? attempt(() => (record.getRegisteredProviderIds as (this: unknown) => unknown).call(registry))
      : undefined;
    const ids = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === "string") : [];
    const nativeFn = record.getRegisteredNativeProvider;
    const configFn = record.getRegisteredProviderConfig;
    const current = new Map<string, { native: unknown; config: unknown }>();
    for (const id of ids) {
      current.set(id, {
        native: typeof nativeFn === "function"
          ? attempt(() => (nativeFn as (id: string) => unknown).call(registry, id))
          : undefined,
        config: typeof configFn === "function"
          ? attempt(() => (configFn as (id: string) => unknown).call(registry, id))
          : undefined,
      });
    }
    return { ids, current };
  }

  private applyProviderChanges(runtime: ModelRuntime, current: Map<string, { native: unknown; config: unknown }>): void {
    for (const [id, previous] of this.providers) {
      const next = current.get(id);
      if (next && next.native === previous.native && next.config === previous.config) continue;
      try { runtime.unregisterProvider(id); } catch { /* stale provider cleanup is best effort */ }
      this.providers.delete(id);
    }
    for (const [id, next] of current) {
      if (this.providers.has(id)) continue;
      try {
        if (next.native) runtime.registerNativeProvider(next.native as Parameters<ModelRuntime["registerNativeProvider"]>[0]);
        else if (next.config) runtime.registerProvider(id, next.config);
        this.providers.set(id, next);
      } catch { /* a provider the fallback runtime rejects stays absent from its registry */ }
    }
  }

  private syncFallbackRuntime(
    runtime: ModelRuntime, registry: unknown, extraProviders: readonly string[] = [],
  ): Promise<void> | undefined {
    const { current } = this.readProviderRegistry(registry);
    let changed = current.size !== this.providers.size;
    if (!changed) {
      for (const [id, next] of current) {
        const previous = this.providers.get(id);
        if (!previous || previous.native !== next.native || previous.config !== next.config) {
          changed = true;
          break;
        }
      }
    }
    const record = isRecord(registry) ? registry : {};
    const hasAuth = typeof record.getProviderAuth === "function" || typeof record.getProviderAuthStatus === "function";
    if (!hasAuth && this.authKeys.size === 0) {
      if (changed) this.applyProviderChanges(runtime, current);
      return undefined;
    }
    const task = this.runtimeTail.catch(() => {}).then(() => this.applyFallbackSync(runtime, registry, extraProviders, current));
    this.runtimeTail = task.catch(() => {});
    return task;
  }

  private async applyFallbackSync(
    runtime: ModelRuntime, registry: unknown, extraProviders: readonly string[],
    current: Map<string, { native: unknown; config: unknown }>,
  ): Promise<void> {
    const record = isRecord(registry) ? registry : {};
    const call = (method: string): unknown => {
      const fn = record[method];
      if (typeof fn !== "function") return undefined;
      try { return (fn as (this: unknown) => unknown).call(registry); } catch { return undefined; }
    };
    const ids = [...current.keys()];
    this.applyProviderChanges(runtime, current);
    const providerIds = new Set<string>(ids);
    for (const method of ["getAll", "getAvailable"]) {
      const models = call(method);
      if (Array.isArray(models)) {
        for (const model of models) if (isRecord(model) && typeof model.provider === "string") providerIds.add(model.provider);
      }
    }
    for (const provider of extraProviders) if (provider) providerIds.add(provider);
    for (const provider of this.authKeys.keys()) providerIds.add(provider);
    for (const provider of providerIds) {
      let status: unknown;
      if (typeof record.getProviderAuthStatus === "function") {
        try { status = (record.getProviderAuthStatus as (provider: string) => unknown).call(registry, provider); } catch { status = undefined; }
      }
      if (isRecord(status) && status.configured === false) {
        if (this.authKeys.has(provider)) {
          try { await runtime.removeRuntimeApiKey(provider); } catch { /* auth cleanup is best effort */ }
          this.authKeys.delete(provider);
        }
        continue;
      }
      if (typeof record.getProviderAuth !== "function") continue;
      let auth: unknown;
      try { auth = await (record.getProviderAuth as (provider: string) => Promise<unknown>).call(registry, provider); } catch { continue; }
      const apiKey = isRecord(auth) && isRecord(auth.auth) && typeof auth.auth.apiKey === "string" && auth.auth.apiKey
        ? auth.auth.apiKey : undefined;
      if (apiKey) {
        if (this.authKeys.get(provider) === apiKey) continue;
        try {
          await runtime.setRuntimeApiKey(provider, apiKey);
          this.authKeys.set(provider, apiKey);
        } catch { /* keep trying on the next run */ }
      } else if (this.authKeys.has(provider)) {
        try { await runtime.removeRuntimeApiKey(provider); } catch { /* auth cleanup is best effort */ }
        this.authKeys.delete(provider);
      }
    }
  }

  private async shutdownSession(session: AgentSession, reason: "quit" | "reload" | "new" | "resume" | "fork"): Promise<void> {
    try {
      const runner = session.extensionRunner;
      if (runner.hasHandlers("session_shutdown")) {
        await runner.emit({ type: "session_shutdown", reason });
      }
    } catch { /* shutdown handlers cannot prevent disposal */ }
    try { session.dispose(); } catch { /* session disposal is best effort */ }
  }

  private recreateChildSession(ctx: ExtensionContext, stored: ChildIndex): SessionManager {
    const location = containedSessionPath(stored.parentId, resolve(subagentDir(stored.parentId), `${Date.now()}_${stored.id}.jsonl`));
    const directory = location?.directory ?? resolve(subagentDir(stored.parentId));
    const fresh = SessionManager.create(ctx.cwd, directory, { id: stored.id, parentSession: ctx.sessionManager.getSessionFile() });
    const header = fresh.getHeader();
    const path = fresh.getSessionFile();
    if (!header || !path) throw new Error(`could not create replacement session for subagent ${stored.id}`);
    const valid = containedSessionPath(stored.parentId, path);
    if (!valid) throw new Error(`subagent session directory escaped its parent directory`);
    if (existsSync(path)) throw new Error(`refusing to overwrite existing subagent session ${path}`);
    atomicWriteFileSync(path, `${JSON.stringify(header)}\n`);
    const opened = SessionManager.open(path, valid.directory);
    if (opened.getSessionId() !== stored.id) throw new Error(`replacement session identity mismatch for ${stored.id}`);
    const openedPath = opened.getSessionFile();
    if (!openedPath || !samePath(openedPath, path)) throw new Error(`replacement session path mismatch for ${stored.id}`);
    return opened;
  }

  private openStoredChild(stored: ChildIndex): { manager: SessionManager; sessionFile: string } {
    const location = containedSessionPath(stored.parentId, stored.sessionFile);
    if (!location) throw new Error(`invalid subagent session path for ${stored.id}`);
    const { file, directory } = location;
    let manager: SessionManager | undefined;
    let corrupt = false;
    if (existsSync(file)) {
      let info;
      try { info = statSync(file); } catch { throw new Error(`could not inspect subagent session ${stored.id}`); }
      if (!info.isFile()) throw new Error(`subagent session path is not a file: ${stored.id}`);
      if (info.size === 0) {
        if (!sessionFileForId(file, stored.id)) throw new Error(`empty subagent session file has unexpected identity: ${stored.id}`);
        corrupt = true;
      } else {
        try {
          manager = SessionManager.open(file, directory);
        } catch (error) {
          if (!sessionFileForId(file, stored.id)) throw error;
          corrupt = true;
        }
      }
    }
    if (manager && !corrupt) {
      if (manager.getSessionId() !== stored.id) throw new Error(`subagent ${stored.id} session file belongs to another session`);
      const openedPath = manager.getSessionFile();
      if (!openedPath || !samePath(openedPath, file)) throw new Error(`subagent ${stored.id} session path mismatch`);
    }
    if (corrupt) {
      quarantineFile(file);
      manager = undefined;
    }
    if (!manager) manager = this.recreateChildSession(this.context(), stored);
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || !containedSessionPath(stored.parentId, sessionFile)) {
      throw new Error(`subagent ${stored.id} session file is outside its directory`);
    }
    return { manager, sessionFile };
  }

  private childStateFromBranch(stored: ChildIndex, branch: readonly unknown[], persona?: Persona): ChildState {
    const latestEntry = branch.findLast((entry) => customEntryOf(entry, CHILD_STATE) !== undefined);
    const raw = latestEntry === undefined ? undefined : customEntryOf(latestEntry, CHILD_STATE)?.data;
    const latest = isChildState(raw) && raw.id === stored.id && raw.parentId === stored.parentId ? raw : undefined;
    const state: ChildState = latest ? { ...latest } : { ...stored, status: "idle" };
    state.id = stored.id;
    state.parentId = stored.parentId;
    if (persona) state.persona = persona;
    if (state.status === "running") {
      Object.assign(state, { status: "interrupted", finishedAt: entryTimestamp(branch.at(-1)) || state.startedAt });
    } else if (state.status !== "idle" && state.finishedAt === undefined) {
      state.finishedAt = entryTimestamp(branch.at(-1)) || state.startedAt;
    }
    if (state.status !== "error") delete state.error;
    if (state.lastToolAt === undefined) {
      const toolEntry = branch.findLast((item) =>
        isMessageEntry(item) && item.message.role === ASSISTANT_ROLE && assistantHasToolCall(item.message));
      if (isMessageEntry(toolEntry) && isRecord(toolEntry.message) && typeof toolEntry.message.timestamp === "number" && Number.isFinite(toolEntry.message.timestamp)) {
        state.lastToolAt = toolEntry.message.timestamp;
      }
    }
    return state;
  }

  private adoptChild(existing: Child, state: ChildState, sessionFile: string, manager: SessionManager): void {
    if (existing.session && existing.manager !== manager) {
      const old = existing.session;
      existing.session = undefined;
      void this.shutdownSession(old, "reload");
    }
    const keep = new Set(["manager", "session", "streaming", "run", "revision", "extensionErrors"]);
    for (const key of Object.keys(existing)) {
      if (!(key in state) && !keep.has(key)) delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, state, { sessionFile, manager, streaming: undefined });
    if (existing.status !== "error") delete existing.error;
    existing.revision++;
  }

  restore(): void {
    const ctx = this.context();
    this.closing = false;
    this.composition = undefined;
    const previous = this.children;
    const next = new Map<string, Child>();
    const indexes = new Map<string, ChildIndex>();
    let sessionId: string | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      const index = childIndexOf(customEntryOf(entry, CHILD_STATE)?.data);
      if (index && (sessionId ??= ctx.sessionManager.getSessionId()) === index.parentId) indexes.set(index.id, index);
    }
    const personas = installedChildPersonas();
    for (const stored of indexes.values()) {
      const existing = previous.get(stored.id);
      if (existing?.run) {
        next.set(stored.id, existing);
        continue;
      }
      const persona = restoredChildPersona(stored.persona, personas);
      if (!persona) continue;
      let manager: SessionManager;
      let sessionFile: string;
      try {
        const reusable = existing
          && existing.parentId === stored.parentId
          && existing.manager.getSessionId() === stored.id
          && existing.manager.getSessionFile()
          && samePath(existing.manager.getSessionFile()!, stored.sessionFile)
          && containedSessionPath(stored.parentId, stored.sessionFile)
          && samePath(existing.manager.getCwd(), ctx.cwd);
        if (reusable) {
          manager = existing.manager;
          sessionFile = existing.manager.getSessionFile()!;
        } else {
          ({ manager, sessionFile } = this.openStoredChild(stored));
        }
      } catch {
        continue;
      }
      if (!manager.getCwd() || !samePath(manager.getCwd(), ctx.cwd)) continue;
      const state = this.childStateFromBranch(stored, manager.getBranch(), persona);
      state.sessionFile = sessionFile;
      if (!samePath(sessionFile, stored.sessionFile)) {
        try {
          this.pi.appendEntry(CHILD_STATE, { id: stored.id, parentId: stored.parentId, persona, sessionFile });
        } catch { /* the child still restores; the next successful save rewrites the index */ }
      }
      const child = existing ?? { ...state, sessionFile, manager, revision: 1 };
      if (existing) this.adoptChild(existing, state, sessionFile, manager);
      next.set(stored.id, child);
    }
    for (const [id, child] of previous) {
      if (next.has(id)) continue;
      this.retired.add(child);
      if (child.run) void child.run.cancel().catch(() => {});
      const session = child.session;
      child.session = undefined;
      child.streaming = undefined;
      if (session) void this.shutdownSession(session, "new");
    }
    this.children = next;
    this.notify();
  }

  async delegate(task: Task, personas: Persona[], signal?: AbortSignal): Promise<ChildResult> {
    if (this.closing || signal?.aborted) throw new Error(this.closing ? "subagent session is closing" : "delegation interrupted");
    let child = this.children.get(task.id);
    if (!child) {
      if (!task.persona || !task.task?.trim()) throw new Error(`new subagent ${task.id} needs persona and task`);
      if (!CHILD_ID_PATTERN.test(task.id)) {
        throw new Error("id must start and end with a letter or digit and contain only letters, digits, dots, hyphens, or underscores");
      }
      const persona = personas.find((candidate) => candidate.name === task.persona && candidate.mode !== "agent");
      if (!persona) throw new Error(`unknown subagent persona: ${task.persona}`);
      const parentId = this.context().sessionManager.getSessionId();
      const manager = SessionManager.create(this.context().cwd, subagentDir(parentId), { id: task.id, parentSession: this.context().sessionManager.getSessionFile() });
      child = { id: task.id, parentId, persona, manager, sessionFile: manager.getSessionFile()!, status: "idle", revision: 0 };
      this.children.set(task.id, child);
      this.save(child);
      this.pi.appendEntry(CHILD_STATE, { id: child.id, parentId, persona, sessionFile: child.sessionFile });
    }
    if (task.persona && task.persona !== child.persona.name) throw new Error(`${task.id} already uses persona ${child.persona.name}`);
    if (child.status === "paused") throw new Error(`${task.id} is paused by the user; only manual resume in /subagents can release it`);
    return this.start(child, task.task, signal);
  }

  async resume(child: Child, task: string): Promise<ChildResult> {
    if (child.run) throw new Error(`${child.id} is running`);
    return this.start(child, task);
  }

  async interrupt(child: Child): Promise<void> {
    const run = child.run;
    if (!run) return;
    Object.assign(child, { status: "paused", finishedAt: child.finishedAt ?? Date.now() });
    try {
      this.save(child);
    } finally {
      await run.cancel();
    }
  }

  private async start(child: Child, task?: string, signal?: AbortSignal): Promise<ChildResult> {
    if (this.retired.has(child) || this.children.get(child.id) !== child) throw new Error(`${child.id} is no longer attached to this session`);
    if (child.run || this.closing) throw new Error(child.run ? `${child.id} is already running` : "subagent session is closing");
    const controller = new AbortController();
    async function cancel() {
      controller.abort();
      child.session?.clearQueue();
      await child.session?.abort();
    }
    const abort = () => void cancel().catch(() => {});
    try {
      this.begin(child);
    } catch (error) {
      this.changed(child);
      throw error;
    }
    signal?.addEventListener("abort", abort, { once: true });
    const result = Promise.resolve().then(async () => {
      let pendingTask = task;
      const aborted = () => controller.signal.aborted;
      const closing = () => this.closing;
      let attempt = await this.run(child, pendingTask, controller.signal);
      let delay = RETRY_BASE_DELAY_MS;
      while (attempt.outcome.status === "error" && attempt.retryable && !aborted() && !closing() && this.autoResume()) {
        if (!(await waitForRetry(delay, controller.signal, closing))) {
          if (aborted() && child.status === "error") {
            Object.assign(child, { status: "interrupted", error: undefined, finishedAt: Date.now() });
            attempt = { ...attempt, outcome: { status: "interrupted", output: attempt.outcome.output } };
            try { this.save(child); } catch { this.changed(child); }
          }
          break;
        }
        if (aborted() || closing()) break;
        if (attempt.taskSent) pendingTask = undefined;
        try {
          this.begin(child);
        } catch (error) {
          attempt = {
            outcome: { status: "error", error: error instanceof Error ? error.message : String(error), output: "" },
            retryable: false, taskSent: attempt.taskSent,
          };
          break;
        }
        attempt = await this.run(child, pendingTask, controller.signal);
        delay = Math.min(RETRY_MAX_DELAY_MS, delay * 2);
      }
      return {
        id: child.id,
        persona: child.persona.name,
        status: child.status,
        output: attempt.outcome.status === "error" && child.status === "error" ? attempt.outcome.error : attempt.outcome.output,
        sessionFile: child.sessionFile,
      };
    }).finally(() => {
      signal?.removeEventListener("abort", abort);
      child.run = undefined;
      this.changed(child);
    });
    child.run = { result, cancel };
    if (signal?.aborted) abort();
    return result;
  }

  private begin(child: Child): void {
    Object.assign(child, { status: "running", error: undefined, elapsedMs: elapsedTime(child), startedAt: Date.now(), finishedAt: undefined });
    try {
      this.save(child);
    } catch (error) {
      Object.assign(child, { error: error instanceof Error ? error.message : String(error), status: "error", finishedAt: Date.now() });
      throw error;
    }
  }

  private snapshotParentComposition(ctx: ExtensionContext): ParentComposition {
    const manager = ctx.sessionManager as unknown;
    const sessionId = attempt(() => {
      const getter = (manager as { getSessionId?: () => unknown } | undefined)?.getSessionId;
      return typeof getter === "function" ? getter.call(manager) : undefined;
    });
    const cached = this.composition;
    if (cached && cached.manager === manager && cached.sessionId === sessionId && cached.cwd === ctx.cwd) return cached.value;
    const value = this.parentComposition(ctx);
    this.composition = { manager, sessionId, cwd: ctx.cwd, value };
    return value;
  }

  private parentComposition(ctx: ExtensionContext): ParentComposition {
    const options = promptOptionsOf(ctx) ?? this.parentPromptOptions;
    const result: ParentComposition = {};
    const allTools = readHostCall(this.pi, "getAllTools");
    const commands = readHostCall(this.pi, "getCommands");
    const paths = new Set<string>();
    const builtins = new Set<string>();
    const promptPaths = new Set<string>();
    const inline = new Map<string, InlineObservation>();
    const observeInline = (info: unknown, kind: "tools" | "commands", name: string) => {
      if (!isRecord(info) || typeof info.path !== "string" || !info.path.startsWith("<inline:")) return;
      const observed = inline.get(info.path) ?? { tools: new Set<string>(), commands: new Set<string>() };
      observed[kind].add(name);
      inline.set(info.path, observed);
    };
    if (Array.isArray(allTools)) {
      for (const tool of allTools) {
        if (!isRecord(tool)) continue;
        if (typeof tool.name === "string") observeInline(tool.sourceInfo, "tools", tool.name);
        extensionInfoFromInfo(tool.sourceInfo, ctx.cwd, paths, builtins);
      }
    }
    if (Array.isArray(commands)) {
      for (const command of commands) {
        if (!isRecord(command)) continue;
        if (command.source === "extension" || (isRecord(command.sourceInfo) && command.sourceInfo.source === "extension")) {
          if (typeof command.name === "string") observeInline(command.sourceInfo, "commands", command.name);
          extensionInfoFromInfo(command.sourceInfo, ctx.cwd, paths, builtins);
        } else if (command.source === "prompt" && isRecord(command.sourceInfo) && typeof command.sourceInfo.path === "string") {
          if (!command.sourceInfo.path.startsWith("<")) {
            const path = extensionPathFromInfo(command.sourceInfo, ctx.cwd);
            if (path) promptPaths.add(path);
          }
        }
      }
    }
    if (paths.size > 0) result.extensionPaths = [...paths];
    const inlineExtensions = [...inline.entries()]
      .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
      .map(([path, observed]) => inlineExtension(path, observed))
      .filter((entry): entry is InlineExtension => entry !== undefined);
    if (inlineExtensions.length > 0) result.inlineExtensions = inlineExtensions;
    const builtinExtensions = [...builtins].map(builtinExtension).filter((entry): entry is InlineExtension => entry !== undefined);
    if (builtinExtensions.length > 0) result.builtinExtensions = builtinExtensions;
    if (Array.isArray(commands)) result.promptPaths = [...promptPaths];
    if (options) {
      if (Array.isArray(options.contextFiles)) result.contextFiles = options.contextFiles.map((file) => ({ path: file.path, content: file.content }));
      if (Array.isArray(options.skills)) result.skills = cloneSkills(options.skills);
      if (typeof options.customPrompt === "string") result.systemPrompt = options.customPrompt;
      if (typeof options.appendSystemPrompt === "string") {
        result.appendSystemPrompt = options.appendSystemPrompt ? [options.appendSystemPrompt] : [];
      }
    }
    if (Array.isArray(allTools)) {
      const names = allTools.flatMap((tool) => isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []);
      result.allowedTools = [...new Set(names)];
    }
    const activeTools = readHostCall(this.pi, "getActiveTools");
    if (Array.isArray(activeTools)) result.activeTools = [...new Set(activeTools.filter((name): name is string => typeof name === "string"))];
    if (result.allowedTools === undefined && Array.isArray(options?.selectedTools)) result.allowedTools = [...options.selectedTools];
    if (result.activeTools === undefined && Array.isArray(options?.selectedTools)) result.activeTools = [...options.selectedTools];
    if (result.allowedTools === undefined && result.activeTools !== undefined) result.allowedTools = [...result.activeTools];
    const trusted = attempt(() => ctx.isProjectTrusted());
    if (typeof trusted === "boolean") result.projectTrusted = trusted;
    return result;
  }

  private childTools(child: Child, composition: SubagentComposition, parent: ParentComposition): string[] | undefined {
    const personaTools = personaToolSelection(child.persona, true);
    if (parent.allowedTools === undefined) return personaTools;
    const allowed = new Set(parent.allowedTools);
    const blocked = new Set(composition.excludedTools);
    const desired = personaTools ?? parent.activeTools ?? parent.allowedTools;
    return desired.filter((name) => allowed.has(name) && !blocked.has(name));
  }

  private async open(child: Child): Promise<AgentSession> {
    if (child.session) return child.session;
    const ctx = this.context();
    const composition = subagentComposition(child.persona);
    const parent = this.snapshotParentComposition(ctx);
    const trusted = parent.projectTrusted ?? attempt(() => ctx.isProjectTrusted()) ?? false;
    const settingsManager = SettingsManager.inMemory(
      { ...this.pi.getSettings(), cacheWarming: "off" },
      { projectTrusted: trusted },
    );
    const factories: InlineExtension[] = [
      ...(parent.builtinExtensions ?? []),
      ...(parent.inlineExtensions ?? []),
      (pi) => composition.install(pi, usePromptPipeline(pi)),
    ];
    const loaderOptions: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), settingsManager,
      extensionFactories: factories,
    };
    if (parent.extensionPaths && parent.extensionPaths.length > 0) loaderOptions.additionalExtensionPaths = parent.extensionPaths;
    if (parent.promptPaths !== undefined) {
      loaderOptions.noPromptTemplates = true;
      if (parent.promptPaths.length > 0) loaderOptions.additionalPromptTemplatePaths = parent.promptPaths;
    }
    loaderOptions.extensionsOverride = (base) => {
      const excluded = new Set<string>();
      const extensions = base.extensions.filter((extension) => {
        if (!composition.excludes(extension.resolvedPath, extension.sourceInfo)) return true;
        excluded.add(extension.path);
        excluded.add(extension.resolvedPath);
        return false;
      });
      if (excluded.size === 0) return base;
      return {
        ...base,
        extensions,
        // Conflict diagnostics are computed before this override, so drop those naming an excluded extension.
        errors: base.errors.filter((error) =>
          !excluded.has(error.path) && ![...excluded].some((path) => error.error.endsWith(` conflicts with ${path}`))),
      };
    };
    const contextFiles = parent.contextFiles;
    if (contextFiles) {
      loaderOptions.noContextFiles = true;
      loaderOptions.agentsFilesOverride = () => ({ agentsFiles: contextFiles });
    }
    const skills = parent.skills;
    if (skills) {
      loaderOptions.noSkills = true;
      loaderOptions.skillsOverride = () => ({ skills, diagnostics: [] });
    }
    const systemPrompt = parent.systemPrompt;
    if (systemPrompt !== undefined) loaderOptions.systemPromptOverride = () => systemPrompt;
    const appendSystemPrompt = parent.appendSystemPrompt;
    if (appendSystemPrompt) loaderOptions.appendSystemPromptOverride = () => appendSystemPrompt;
    const resources = new DefaultResourceLoader(loaderOptions);
    await resources.reload();
    if (resources.getExtensions().errors.length) {
      throw new Error(resources.getExtensions().errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
    }
    const registry = ctx.modelRegistry as unknown;
    const sharedRuntime = modelRuntimeFromRegistry(registry);
    let runtime: ModelRuntime;
    if (sharedRuntime) {
      runtime = sharedRuntime;
    } else {
      runtime = await this.getFallbackRuntime();
      const pending = this.syncFallbackRuntime(runtime, registry, ctx.model?.provider ? [ctx.model.provider] : []);
      if (pending) await pending;
    }
    const tools = this.childTools(child, composition, parent);
    const session = (await createAgentSession({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), resourceLoader: resources, settingsManager,
      modelRuntime: runtime, model: ctx.model, thinkingLevel: ctx.thinkingLevel, sessionManager: child.manager,
      tools, excludeTools: [...composition.excludedTools],
      customTools: composition.shellTools(() => settingsManager.getSettings()),
    })).session;
    child.session = session;
    await session.bindExtensions({
      mode: "json",
      onError: (error) => {
        (child.extensionErrors ??= []).push(error.error);
        this.changed(child);
      },
    }).catch((error: unknown) => {
      session.dispose();
      child.session = undefined;
      throw error;
    });
    session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        child.lastToolAt = Date.now();
        this.changed(child);
      } else {
        if ((event.type === "message_start" || event.type === "message_update") && event.message.role === ASSISTANT_ROLE) child.streaming = event.message;
        else if (event.type === "message_end") child.streaming = undefined;
        this.changed(child);
      }
    });
    return session;
  }

  private syncRuntimeFor(child: Child, ctx: ExtensionContext): Promise<void> | undefined {
    const session = child.session;
    if (!session) return undefined;
    const registry = ctx.modelRegistry as unknown;
    const runtime = session.modelRuntime;
    if (modelRuntimeFromRegistry(registry) === runtime) return undefined;
    return this.syncFallbackRuntime(runtime, registry, ctx.model?.provider ? [ctx.model.provider] : []);
  }

  private async run(child: Child, task: string | undefined, signal: AbortSignal): Promise<RunAttempt> {
    let outcome: RunOutcome = { status: "done", output: "" };
    let retryable = false;
    let taskSent = false;
    try {
      signal.throwIfAborted();
      const ctx = this.context();
      const session = await this.open(child);
      signal.throwIfAborted();
      const syncing = this.syncRuntimeFor(child, ctx);
      if (syncing) await syncing;
      const entryCount = child.manager.getEntryCount();
      retryable = true;
      if (task?.trim()) {
        await session.prompt(task, { expandPromptTemplates: false, source: "extension" });
        taskSent = true;
      } else {
        await session.sendCustomMessage({ customType: WAKE, content: "", display: false }, { triggerTurn: true });
        taskSent = true;
      }
      const entries = child.manager.getEntries();
      let last: unknown;
      for (let index = entries.length - 1; index >= entryCount; index--) {
        const item = entries[index];
        if (!isMessageEntry(item)) continue;
        const message: unknown = item.message;
        if (isRecord(message) && message.role === ASSISTANT_ROLE) {
          last = message;
          break;
        }
      }
      const output = assistantOutput(last);
      outcome = { status: "done", output };
      if (isRecord(last) && last.stopReason === "error") {
        const message = typeof last.errorMessage === "string" && last.errorMessage ? last.errorMessage : "subagent request failed";
        outcome = { status: "error", error: message, output };
      } else if (isRecord(last) && last.stopReason === "aborted") {
        outcome = { status: "interrupted", output };
      }
    } catch (caught) {
      outcome = signal.aborted
        ? { status: "interrupted", output: "" }
        : { status: "error", error: caught instanceof Error ? caught.message : String(caught), output: "" };
    } finally {
      if (!signal.aborted && outcome.status === "error") child.error = outcome.error;
      else child.error = undefined;
      child.status = child.status === "paused" ? "paused" : signal.aborted ? "interrupted" : outcome.status;
      const finishedAt = child.status === "paused" && child.finishedAt !== undefined ? child.finishedAt : Date.now();
      Object.assign(child, { streaming: undefined, finishedAt });
      try { this.save(child); } catch { this.changed(child); }
      if (this.retired.has(child)) {
        const session = child.session;
        child.session = undefined;
        if (session) void this.shutdownSession(session, "new");
      }
    }
    return { outcome, retryable, taskSent };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.composition = undefined;
    await Promise.all(this.list().map(async (child) => {
      const run = child.run;
      if (run) {
        await run.cancel().catch(() => {});
        await run.result.catch(() => {});
      }
      const session = child.session;
      child.session = undefined;
      child.streaming = undefined;
      if (session) await this.shutdownSession(session, "quit");
    }));
    this.fallbackRuntime = undefined;
    this.runtimePromise = undefined;
    this.providers.clear();
    this.authKeys.clear();
  }
}
