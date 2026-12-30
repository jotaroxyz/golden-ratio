import {
  existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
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
import { trackSidebarChild } from "../piutify/projects.ts";
import { usePromptPipeline } from "../prompt.ts";
import { isRecord } from "../util.ts";
import { singleLine } from "../tui/text.ts";
import { parsePersona, resolveAgentsDirectory, type Capabilities, type Persona } from "./personas.ts";
import { isThinkingLevel, modelReference, resolveModel, type ChatModel } from "./model.ts";
import { isOwnExtension, personaToolSelection, subagentComposition, type SubagentComposition } from "./policy.ts";

export { CHILD_STATE };
export { wrapChildBash } from "./policy.ts";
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
  extensionErrors?: string[];
}

interface Task {
  id: string;
  persona?: string;
  task?: string;
  model?: string;
  thinking?: string;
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

const TRANSIENT_SESSION_CODES = new Set([
  "EACCES", "EPERM", "EIO", "EMFILE", "ENFILE", "EBUSY", "ENOMEM", "ETIMEDOUT",
  "EAGAIN", "EWOULDBLOCK", "EINTR", "ENOSPC", "ENXIO", "ESTALE", "EOVERFLOW", "EFBIG", "EROFS",
]);

function isTransientSessionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && isRecord(current); depth++) {
    const code = current.code;
    if (typeof code === "string" && TRANSIENT_SESSION_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notifyParent(ctx: ExtensionContext, message: string, type: "warning" | "error" = "warning"): boolean {
  const text = singleLine(message);
  if (!text) return false;
  try {
    const ui = ctx.ui as Partial<ExtensionContext["ui"]> | undefined;
    if (!ui || typeof ui.notify !== "function") return false;
    ui.notify(text, type);
    return true;
  } catch {
    return false;
  }
}

interface ChildPersonaCatalog {
  personas: Map<string, Persona>;
  errors: Map<string, string>;
  unavailable?: string;
}

function installedChildPersonas(): ChildPersonaCatalog {
  const configured = attempt(() => readSectionSnapshotSync("agents").value.directory); /* The config section may not be registered in isolated unit tests. */
  const directory = resolveAgentsDirectory(configured);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    return {
      personas: new Map(),
      errors: new Map(),
      unavailable: `subagent persona catalog unavailable: ${errorMessage(error)}`,
    };
  }
  const personas = new Map<string, Persona>();
  const errors = new Map<string, string>();
  const files = entries
    .filter((entry) => /\.md$/i.test(entry.name) && (entry.isFile() || entry.isSymbolicLink()))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const file of files) {
    const name = basename(file.name, file.name.slice(-3));
    try {
      const persona = parsePersona(name, readFileSync(join(directory, file.name), "utf8"));
      if (persona.mode === "agent") {
        errors.set(persona.name, "persona mode does not allow subagents");
        continue;
      }
      if (personas.has(persona.name)) continue;
      personas.set(persona.name, persona);
    } catch (error) {
      errors.set(name, errorMessage(error));
    }
  }
  return { personas, errors };
}

function restoredChildPersona(stored: unknown, catalog: ChildPersonaCatalog): { persona?: Persona; warning?: string } {
  if (!isRecord(stored) || typeof stored.name !== "string" || !stored.name) {
    return { warning: "subagent persona record is invalid" };
  }
  if (catalog.unavailable) return { warning: catalog.unavailable };
  const persona = catalog.personas.get(stored.name);
  if (persona && persona.mode !== "agent") return { persona };
  const detail = catalog.errors.get(stored.name);
  return {
    warning: detail
      ? `subagent persona unavailable: ${stored.name}: ${detail}`
      : `subagent persona unavailable: ${stored.name}`,
  };
}

function sameStringList(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === null || right === null) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function samePersona(left: Persona, right: Persona): boolean {
  return left.name === right.name
    && left.description === right.description
    && left.mode === right.mode
    && left.prompt === right.prompt
    && left.model === right.model
    && left.thinking === right.thinking
    && sameStringList(left.tools, right.tools)
    && sameStringList(left.bash, right.bash);
}

function abortError(signal: AbortSignal): Error {
  try {
    signal.throwIfAborted();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new Error("subagent execution aborted");
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const finish = (settle: () => void) => {
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
    );
  });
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

function assistantContents(message: unknown): unknown[] {
  return isRecord(message) && Array.isArray(message.content) ? message.content : [];
}

function assistantOutput(message: unknown): string {
  const texts: string[] = [];
  for (const part of assistantContents(message)) {
    if (isAssistantPart(part) && part.type === "text") texts.push(part.text);
  }
  return texts.join("\n");
}

function assistantHasToolCall(message: unknown): boolean {
  return assistantContents(message).some((part) => isAssistantPart(part) && part.type === "toolCall");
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
  private runtimeGeneration = 0;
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
    private parentCapabilities: () => Capabilities | undefined = () => undefined,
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

  private currentParentCapabilities(): Capabilities | undefined {
    try {
      return this.parentCapabilities();
    } catch {
      return { tools: [], bash: null };
    }
  }

  private notifyHost(message: string, type: "warning" | "error" = "warning"): void {
    try {
      notifyParent(this.context(), message, type);
    } catch { /* a missing parent context cannot block child lifecycle decisions */ }
  }

  private extensionErrorSummary(child: Child): string {
    const errors = child.extensionErrors;
    if (!errors || errors.length === 0) return "";
    return `extension error${errors.length === 1 ? "" : "s"}: ${errors.map((error) => singleLine(error)).filter(Boolean).join("; ")}`;
  }

  private recordExtensionError(child: Child, error: string): void {
    const message = singleLine(error) || "extension error";
    (child.extensionErrors ??= []).push(message);
    child.error = this.extensionErrorSummary(child);
    this.notifyHost(`subagent ${child.id} extension error: ${message}`, "warning");
    this.changed(child);
  }

  private save(child: Child): void {
    const data: Record<string, unknown> = Object.fromEntries(
      ["id", "parentId", "persona", "sessionFile", "status", "error", "model", "thinking", "elapsedMs", "startedAt", "finishedAt", "lastToolAt"]
        .map((field) => [field, child[field as keyof ChildState]]),
    );
    if (child.status !== "error") delete data.error;
    child.manager.appendCustomEntry(CHILD_STATE, data);
    this.changed(child);
  }

  private resetFallbackRuntime(): void {
    this.runtimeGeneration++;
    this.runtimePromise = undefined;
    this.fallbackRuntime = undefined;
    this.runtimeTail = Promise.resolve();
    this.providers.clear();
    this.authKeys.clear();
  }

  private discardRuntime(runtime: ModelRuntime): void {
    const dispose = (runtime as unknown as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try { void (dispose as () => unknown).call(runtime); } catch { /* late runtime cleanup is best effort */ }
  }

  private getFallbackRuntime(): Promise<ModelRuntime> {
    if (this.fallbackRuntime) return Promise.resolve(this.fallbackRuntime);
    if (this.runtimePromise) return this.runtimePromise;
    const generation = this.runtimeGeneration;
    const pending = ModelRuntime.create({
      credentials: new HostCredentials(hostAuthPath()), modelsPath: hostModelsPath(), refreshOnCreate: false,
    }).then((runtime) => {
      if (this.runtimeGeneration !== generation) {
        this.discardRuntime(runtime);
        throw new Error("subagent fallback runtime was invalidated before creation completed");
      }
      this.fallbackRuntime = runtime;
      this.runtimePromise = undefined;
      return runtime;
    }, (error: unknown) => {
      if (this.runtimeGeneration === generation) this.runtimePromise = undefined;
      throw error;
    });
    this.runtimePromise = pending;
    return pending;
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
    generation = this.runtimeGeneration,
  ): Promise<void> | undefined {
    if (this.runtimeGeneration !== generation) return undefined;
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
    const task = this.runtimeTail.catch(() => {}).then(() => {
      if (this.runtimeGeneration !== generation) return;
      return this.applyFallbackSync(runtime, registry, extraProviders, current, generation);
    });
    this.runtimeTail = task.catch(() => {});
    return task;
  }

  private async applyFallbackSync(
    runtime: ModelRuntime, registry: unknown, extraProviders: readonly string[],
    current: Map<string, { native: unknown; config: unknown }>,
    generation: number,
  ): Promise<void> {
    if (this.runtimeGeneration !== generation) return;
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
      if (this.runtimeGeneration !== generation) return;
      let status: unknown;
      if (typeof record.getProviderAuthStatus === "function") {
        try { status = (record.getProviderAuthStatus as (provider: string) => unknown).call(registry, provider); } catch { status = undefined; }
      }
      if (isRecord(status) && status.configured === false) {
        if (this.authKeys.has(provider)) {
          if (this.runtimeGeneration !== generation) return;
          try { await runtime.removeRuntimeApiKey(provider); } catch { /* auth cleanup is best effort */ }
          if (this.runtimeGeneration !== generation) return;
          this.authKeys.delete(provider);
        }
        continue;
      }
      if (typeof record.getProviderAuth !== "function") continue;
      let auth: unknown;
      try { auth = await (record.getProviderAuth as (provider: string) => Promise<unknown>).call(registry, provider); } catch { continue; }
      if (this.runtimeGeneration !== generation) return;
      const apiKey = isRecord(auth) && isRecord(auth.auth) && typeof auth.auth.apiKey === "string" && auth.auth.apiKey
        ? auth.auth.apiKey : undefined;
      if (apiKey) {
        if (this.authKeys.get(provider) === apiKey) continue;
        if (this.runtimeGeneration !== generation) return;
        try {
          await runtime.setRuntimeApiKey(provider, apiKey);
          if (this.runtimeGeneration !== generation) return;
          this.authKeys.set(provider, apiKey);
        } catch { /* keep trying on the next run */ }
      } else if (this.authKeys.has(provider)) {
        if (this.runtimeGeneration !== generation) return;
        try { await runtime.removeRuntimeApiKey(provider); } catch { /* auth cleanup is best effort */ }
        if (this.runtimeGeneration !== generation) return;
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
    let fileInfo: ReturnType<typeof statSync> | undefined;
    try {
      fileInfo = statSync(file);
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") {
        if (isTransientSessionError(error)) throw error;
        throw new Error(`could not inspect subagent session ${stored.id}: ${errorMessage(error)}`, { cause: error });
      }
    }
    if (fileInfo) {
      if (!fileInfo.isFile()) throw new Error(`subagent session path is not a file: ${stored.id}`);
      if (fileInfo.size === 0) {
        if (!sessionFileForId(file, stored.id)) throw new Error(`empty subagent session file has unexpected identity: ${stored.id}`);
        corrupt = true;
      } else {
        try {
          manager = SessionManager.open(file, directory);
        } catch (error) {
          if (isTransientSessionError(error)) throw error;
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
    const managerChanged = existing.manager !== manager;
    if (existing.session && managerChanged) {
      const old = existing.session;
      existing.session = undefined;
      void this.shutdownSession(old, "reload");
    }
    if (managerChanged) existing.extensionErrors = undefined;
    const keep = new Set(["manager", "session", "streaming", "run", "revision", "extensionErrors"]);
    for (const key of Object.keys(existing)) {
      if (!(key in state) && !keep.has(key)) delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, state, { sessionFile, manager, streaming: undefined });
    if (existing.status !== "error") existing.error = this.extensionErrorSummary(existing) || undefined;
    existing.revision++;
  }

  private persistChildIndex(child: Child): void {
    try {
      this.pi.appendEntry(CHILD_STATE, {
        id: child.id, parentId: child.parentId, persona: child.persona, sessionFile: child.sessionFile,
      });
    } catch { /* the child still runs; the next successful save rewrites the index */ }
  }

  private adoptChildPersona(child: Child, persona: Persona): void {
    if (samePersona(child.persona, persona)) return;
    const oldSession = child.session;
    child.persona = persona;
    child.session = undefined;
    child.streaming = undefined;
    child.extensionErrors = undefined;
    if (child.status !== "error") child.error = undefined;
    if (oldSession) void this.shutdownSession(oldSession, "reload");
    this.persistChildIndex(child);
    this.changed(child);
  }

  private retireChild(child: Child, reason: "new" | "reload"): void {
    if (this.retired.has(child)) return;
    this.retired.add(child);
    if (child.run) void child.run.cancel().catch(() => {});
    const session = child.session;
    child.session = undefined;
    child.streaming = undefined;
    if (session) void this.shutdownSession(session, reason);
  }

  private cancelRunAndAdoptPersona(child: Child, persona: Persona): void {
    if (child.run) void child.run.cancel().catch(() => {});
    this.adoptChildPersona(child, persona);
  }

  restore(): void {
    const ctx = this.context();
    this.closing = false;
    this.composition = undefined;
    this.resetFallbackRuntime();
    const previous = this.children;
    const next = new Map<string, Child>();
    const indexes = new Map<string, ChildIndex>();
    let sessionId: string | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      const index = childIndexOf(customEntryOf(entry, CHILD_STATE)?.data);
      if (index && (sessionId ??= ctx.sessionManager.getSessionId()) === index.parentId) indexes.set(index.id, index);
    }
    const catalog = installedChildPersonas();
    if (catalog.unavailable && indexes.size > 0) notifyParent(ctx, catalog.unavailable, "warning");
    let transientError: Error | undefined;
    for (const stored of indexes.values()) {
      const existing = previous.get(stored.id);
      const restored = restoredChildPersona(stored.persona, catalog);
      if (!restored.persona) {
        if (restored.warning && !catalog.unavailable) {
          notifyParent(ctx, `subagent ${stored.id}: ${restored.warning}`, "warning");
        }
        continue;
      }
      const persona = restored.persona;
      const personaChanged = !samePersona(stored.persona, persona)
        || (existing !== undefined && !samePersona(existing.persona, persona));
      if (existing?.run && !personaChanged) {
        next.set(stored.id, existing);
        continue;
      }
      const rebuildRunning = existing?.run !== undefined && personaChanged;
      let manager: SessionManager;
      let sessionFile: string;
      let skipRestore = false;
      try {
        if (rebuildRunning) {
          const existingFile = existing.manager.getSessionFile();
          const sameFile = !!existingFile && samePath(existingFile, stored.sessionFile);
          const reusable = existing.parentId === stored.parentId
            && existing.manager.getSessionId() === stored.id
            && sameFile
            && containedSessionPath(stored.parentId, stored.sessionFile)
            && samePath(existing.manager.getCwd(), ctx.cwd);
          if (reusable) {
            manager = existing.manager;
            sessionFile = existingFile!;
          } else if (sameFile) {
            // Another manager on the same file would race the retiring run; retire this child instead.
            skipRestore = true;
            manager = existing.manager;
            sessionFile = existingFile!;
          } else {
            ({ manager, sessionFile } = this.openStoredChild(stored));
          }
        } else {
          const reusable = !personaChanged
            && existing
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
        }
      } catch (error) {
        if (isTransientSessionError(error)) {
          notifyParent(ctx, `subagent ${stored.id} session read failed: ${errorMessage(error)}`, "warning");
          transientError ??= error instanceof Error ? error : new Error(errorMessage(error));
          if (existing) {
            if (!samePersona(existing.persona, persona)) this.cancelRunAndAdoptPersona(existing, persona);
            next.set(stored.id, existing);
          }
          continue;
        }
        continue;
      }
      if (skipRestore) continue;
      if (!manager.getCwd() || !samePath(manager.getCwd(), ctx.cwd)) continue;
      const state = this.childStateFromBranch(stored, manager.getBranch(), persona);
      state.sessionFile = sessionFile;
      if (personaChanged || !samePath(sessionFile, stored.sessionFile)) {
        try {
          this.pi.appendEntry(CHILD_STATE, { id: stored.id, parentId: stored.parentId, persona, sessionFile });
        } catch { /* the child still restores; the next successful save rewrites the index */ }
      }
      let child: Child;
      if (existing && !rebuildRunning) {
        this.adoptChild(existing, state, sessionFile, manager);
        child = existing;
      } else {
        child = { ...state, sessionFile, manager, revision: 1 };
      }
      next.set(stored.id, child);
    }
    for (const [id, child] of previous) {
      if (next.get(id) === child) continue;
      this.retireChild(child, "new");
    }
    this.children = next;
    this.notify();
    if (transientError !== undefined) throw transientError;
  }

  async delegate(task: Task, personas: Persona[], signal?: AbortSignal): Promise<ChildResult> {
    if (this.closing || signal?.aborted) throw new Error(this.closing ? "subagent session is closing" : "delegation interrupted");
    let requestedModel: ChatModel | undefined;
    let requestedThinking: ThinkingLevel | undefined;
    if (task.model !== undefined) requestedModel = resolveModel(this.context().modelRegistry, task.model);
    if (task.thinking !== undefined) {
      if (!isThinkingLevel(task.thinking)) throw new Error(`invalid thinking level: ${task.thinking}`);
      requestedThinking = task.thinking;
    }
    let child = this.children.get(task.id);
    if (!child) {
      if (!task.persona || !task.task?.trim()) throw new Error(`new subagent ${task.id} needs persona and task`);
      if (!CHILD_ID_PATTERN.test(task.id)) {
        throw new Error("id must start and end with a letter or digit and contain only letters, digits, dots, hyphens, or underscores");
      }
      const persona = personas.find((candidate) => candidate.name === task.persona && candidate.mode !== "agent");
      if (!persona) throw new Error(`unknown subagent persona: ${task.persona}`);
      if (!requestedModel && persona.model) requestedModel = resolveModel(this.context().modelRegistry, persona.model);
      const thinking = requestedThinking ?? persona.thinking;
      const parentId = this.context().sessionManager.getSessionId();
      const manager = SessionManager.create(this.context().cwd, subagentDir(parentId), { id: task.id, parentSession: this.context().sessionManager.getSessionFile() });
      child = {
        id: task.id, parentId, persona, manager, sessionFile: manager.getSessionFile()!, status: "idle", revision: 0,
        ...(requestedModel ? { model: modelReference(requestedModel) } : {}),
        ...(thinking ? { thinking } : {}),
      };
      this.children.set(task.id, child);
      this.save(child);
      this.persistChildIndex(child);
    } else if (!child.run) {
      const current = child;
      const fresh = personas.find((candidate) => candidate.name === current.persona.name && candidate.mode !== "agent");
      if (!fresh) {
        const message = `subagent persona unavailable: ${current.persona.name}`;
        this.notifyHost(message, "warning");
        throw new Error(message);
      }
      this.adoptChildPersona(current, fresh);
    }
    if (task.persona && task.persona !== child.persona.name) throw new Error(`${task.id} already uses persona ${child.persona.name}`);
    if (child.status === "paused") throw new Error(`${task.id} is paused by the user; only manual resume in /subagents can release it`);
    if (requestedModel) child.model = modelReference(requestedModel);
    if (requestedThinking) child.thinking = requestedThinking;
    return this.start(child, task.task, signal);
  }

  async resume(child: Child, task: string): Promise<ChildResult> {
    if (child.run) throw new Error(`${child.id} is running`);
    const catalog = installedChildPersonas();
    if (catalog.unavailable) {
      this.notifyHost(catalog.unavailable, "warning");
      throw new Error(catalog.unavailable);
    }
    const persona = catalog.personas.get(child.persona.name);
    if (!persona || persona.mode === "agent") {
      const detail = catalog.errors.get(child.persona.name);
      const message = detail
        ? `subagent persona unavailable: ${child.persona.name}: ${detail}`
        : `subagent persona unavailable: ${child.persona.name}`;
      this.notifyHost(message, "warning");
      throw new Error(message);
    }
    this.adoptChildPersona(child, persona);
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
    child.extensionErrors = undefined;
    const controller = new AbortController();
    const sidebar = trackSidebarChild({
      parentId: child.parentId, childId: child.id, cwd: child.manager.getCwd(), name: child.id, file: child.sessionFile,
    });
    async function cancel() {
      controller.abort();
      child.session?.clearQueue();
      await Promise.all([sidebar(undefined), child.session?.abort()]);
    }
    const abort = () => void cancel().catch(() => {});
    try {
      this.begin(child);
    } catch (error) {
      this.changed(child);
      throw error;
    }
    signal?.addEventListener("abort", abort, { once: true });
    let finalState: "done" | "failed" | undefined;
    const result = Promise.resolve().then(async () => {
      let pendingTask = task;
      const aborted = () => controller.signal.aborted;
      const closing = () => this.closing;
      if (!aborted() && !closing()) void sidebar("running");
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
      const output = attempt.outcome.status === "error" && child.status === "error" ? attempt.outcome.error : attempt.outcome.output;
      const extensionSummary = this.extensionErrorSummary(child);
      const extensionErrors = child.extensionErrors?.length ? [...child.extensionErrors] : undefined;
      finalState = !aborted() && !closing() && !this.retired.has(child)
        ? child.status === "done" ? "done" : child.status === "error" ? "failed" : undefined
        : undefined;
      return {
        id: child.id,
        persona: child.persona.name,
        status: child.status,
        output: extensionSummary ? `${output}${output ? "\n" : ""}${extensionSummary}` : output,
        sessionFile: child.sessionFile,
        ...(extensionErrors ? { extensionErrors } : {}),
      };
    }).finally(async () => {
      signal?.removeEventListener("abort", abort);
      await sidebar(finalState);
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

  private childTools(
    child: Child,
    composition: SubagentComposition,
    parent: ParentComposition,
    parentCapabilities: Capabilities | undefined,
  ): string[] | undefined {
    const personaTools = personaToolSelection(child.persona, true);
    const blocked = new Set(composition.excludedTools);
    let desired = personaTools;
    if (parent.allowedTools !== undefined) {
      const allowed = new Set(parent.allowedTools);
      const base = desired ?? parent.activeTools ?? parent.allowedTools;
      desired = base.filter((name) => allowed.has(name));
    }
    if (Array.isArray(parentCapabilities?.tools)) {
      const allowed = new Set(parentCapabilities.tools);
      const base = desired ?? parent.activeTools ?? parentCapabilities.tools;
      desired = base.filter((name) => allowed.has(name));
    }
    return desired?.filter((name) => !blocked.has(name));
  }

  private async open(child: Child, signal?: AbortSignal): Promise<AgentSession> {
    if (signal?.aborted) throw abortError(signal);
    const ctx = this.context();
    if (child.session) {
      const previousThinking = child.session.thinkingLevel;
      if (child.model) {
        const model = resolveModel(ctx.modelRegistry, child.model);
        const current = child.session.model;
        if (!current || current.provider !== model.provider || current.id !== model.id) await child.session.setModel(model);
      }
      const thinking = child.thinking ?? previousThinking;
      if (child.session.thinkingLevel !== thinking) child.session.setThinkingLevel(thinking);
      return child.session;
    }
    const composition = subagentComposition(child.persona, () => this.currentParentCapabilities());
    const parentCapabilities = this.currentParentCapabilities();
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
    if (signal?.aborted) throw abortError(signal);
    if (resources.getExtensions().errors.length) {
      throw new Error(resources.getExtensions().errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
    }
    const registry = ctx.modelRegistry as unknown;
    const sharedRuntime = modelRuntimeFromRegistry(registry);
    let runtime: ModelRuntime;
    if (sharedRuntime) {
      runtime = sharedRuntime;
    } else {
      const generation = this.runtimeGeneration;
      const runtimePromise = this.getFallbackRuntime();
      runtime = signal ? await raceAbort(runtimePromise, signal) : await runtimePromise;
      if (this.runtimeGeneration !== generation) throw new Error("subagent fallback runtime was invalidated before use");
      const pending = this.syncFallbackRuntime(runtime, registry, ctx.model?.provider ? [ctx.model.provider] : [], generation);
      if (pending) await (signal ? raceAbort(pending, signal) : pending);
      if (this.runtimeGeneration !== generation) throw new Error("subagent fallback runtime was invalidated during sync");
    }
    if (signal?.aborted) throw abortError(signal);
    const tools = this.childTools(child, composition, parent, parentCapabilities);
    const session = (await createAgentSession({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), resourceLoader: resources, settingsManager,
      modelRuntime: runtime,
      model: child.model ? resolveModel(ctx.modelRegistry, child.model) : ctx.model,
      thinkingLevel: child.thinking ?? ctx.thinkingLevel,
      sessionManager: child.manager,
      tools, excludeTools: [...composition.excludedTools],
      customTools: composition.shellTools(() => settingsManager.getSettings()),
    })).session;
    if (signal?.aborted) {
      session.dispose();
      throw abortError(signal);
    }
    child.session = session;
    try {
      const binding = session.bindExtensions({
        mode: "json",
        onError: (error) => this.recordExtensionError(child, error.error),
      });
      await (signal ? raceAbort(binding, signal) : binding);
    } catch (error) {
      session.dispose();
      if (child.session === session) child.session = undefined;
      throw error;
    }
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
    return this.syncFallbackRuntime(runtime, registry, ctx.model?.provider ? [ctx.model.provider] : [], this.runtimeGeneration);
  }

  private async run(child: Child, task: string | undefined, signal: AbortSignal): Promise<RunAttempt> {
    let outcome: RunOutcome = { status: "done", output: "" };
    let retryable = false;
    let taskSent = false;
    try {
      signal.throwIfAborted();
      const ctx = this.context();
      const session = await this.open(child, signal);
      signal.throwIfAborted();
      const syncing = this.syncRuntimeFor(child, ctx);
      if (syncing) await raceAbort(syncing, signal);
      signal.throwIfAborted();
      const entryCount = child.manager.getEntryCount();
      retryable = true;
      if (task?.trim()) {
        signal.throwIfAborted();
        await session.prompt(task, { expandPromptTemplates: false, source: "extension" });
        taskSent = true;
      } else {
        signal.throwIfAborted();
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
      else child.error = this.extensionErrorSummary(child) || undefined;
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
    this.resetFallbackRuntime();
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
  }
}
