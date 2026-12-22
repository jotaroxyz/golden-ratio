import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type BuildSystemPromptOptions, type ExtensionAPI, type ExtensionContext,
  type InlineExtension, type PromptTemplate, type ResourceLoader, type Skill,
} from "@earendil-works/pi-coding-agent";
import { atomicWriteFileSync } from "../fs.ts";
import { hostAuthPath, hostModelsPath, subagentDir } from "../paths.ts";
import {
  ASSISTANT_ROLE, CHILD_STATE, WAKE, childIndexOf, customEntryOf, entryTimestamp, isChildState,
  isMessageEntry, type ChildIndex, type ChildState,
} from "../session.ts";
import { usePromptPipeline } from "../prompt.ts";
import { isRecord } from "../util.ts";
import type { Persona } from "./personas.ts";
import { isOwnExtension, personaToolSelection, subagentComposition, type SubagentComposition } from "./policy.ts";

export { CHILD_STATE };
export type { ChildState };
export interface Child extends ChildState {
  manager: SessionManager;
  session?: AgentSession;
  streaming?: AssistantMessage;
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

type SettingsSnapshot = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

type ParentLoader = Partial<ResourceLoader> & {
  extensionFactories?: unknown;
  builtinExtensions?: unknown;
};

interface ParentComposition {
  exactExtensions?: boolean;
  extensionPaths?: string[];
  extensionFactories?: InlineExtension[];
  skills?: Skill[];
  prompts?: PromptTemplate[];
  contextFiles?: { path: string; content: string }[];
  systemPrompt?: string;
  appendSystemPrompt?: string[];
  settings?: SettingsSnapshot;
  projectTrusted?: boolean;
  allowedTools?: string[];
  activeTools?: string[];
}

type AssistantPart =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

const RETRY_BASE_DELAY_MS = 50;
const RETRY_MAX_DELAY_MS = 1000;

function attempt<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch {
    return undefined;
  }
}

function findParentLoader(value: unknown, depth = 0): ParentLoader | undefined {
  if (!isRecord(value) || depth > 2) return undefined;
  if (typeof value.getExtensions === "function" && typeof value.getSkills === "function") {
    return value;
  }
  for (const key of ["resourceLoader", "resources", "loader", "session", "agentSession", "agent"]) {
    const found = findParentLoader(value[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

function promptOptionsOf(value: unknown): BuildSystemPromptOptions | undefined {
  if (!isRecord(value)) return undefined;
  const getter = value.getSystemPromptOptions;
  if (typeof getter !== "function") return undefined;
  const result = attempt(() => (getter as (this: unknown) => unknown).call(value));
  return isRecord(result) ? result as unknown as BuildSystemPromptOptions : undefined;
}

function readExtensionFactories(loader: ParentLoader): InlineExtension[] {
  const record = loader as unknown as Record<string, unknown>;
  const factories: InlineExtension[] = [];
  if (Array.isArray(record.extensionFactories)) {
    for (const factory of record.extensionFactories) {
      if (typeof factory === "function") factories.push(factory as InlineExtension);
      else if (isRecord(factory) && typeof factory.factory === "function") factories.push(factory as unknown as InlineExtension);
    }
  }
  if (record.builtinExtensions instanceof Map) {
    for (const builtin of (record.builtinExtensions as Map<unknown, unknown>).values()) {
      if (isRecord(builtin) && typeof builtin.factory === "function") factories.push(builtin as unknown as InlineExtension);
    }
  }
  return factories;
}

function extensionPathFromInfo(info: unknown, cwd: string, paths: Set<string>): void {
  if (!isRecord(info) || typeof info.path !== "string") return;
  const path = info.path;
  if (path.startsWith("<") || path.startsWith("builtin:")) return;
  const baseDir = typeof info.baseDir === "string" ? info.baseDir : undefined;
  if (isOwnExtension(path, baseDir === undefined ? { path } : { path, baseDir })) return;
  paths.add(isAbsolute(path) ? path : resolve(cwd, path));
}

function readHostCall(value: unknown, method: string): unknown {
  if (!isRecord(value)) return undefined;
  const fn = value[method];
  if (typeof fn !== "function") return undefined;
  return attempt(() => (fn as (this: unknown) => unknown).call(value));
}

function hostCall(ctx: ExtensionContext, pi: ExtensionAPI, method: string): unknown {
  const contextRecord = ctx as unknown as Record<string, unknown>;
  for (const candidate of [pi, ctx, contextRecord.session, contextRecord.agentSession, contextRecord.agent]) {
    const result = readHostCall(candidate, method);
    if (result !== undefined) return result;
  }
  return undefined;
}

function cloneSkills(skills: readonly Skill[]): Skill[] {
  return skills.map((skill) => ({ ...skill, sourceInfo: { ...skill.sourceInfo } }));
}

function clonePrompts(prompts: readonly PromptTemplate[]): PromptTemplate[] {
  return prompts.map((prompt) => ({ ...prompt, sourceInfo: { ...prompt.sourceInfo } }));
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
  private runtime?: Promise<ModelRuntime>;
  private providers = new Map<string, { native: unknown; config: unknown }>();
  private closing = false;
  private parentPromptOptions?: BuildSystemPromptOptions;
  private composition?: { manager: unknown; sessionId: unknown; cwd: string | undefined; value: ParentComposition };
  private seenEntries = new WeakMap<Child, number>();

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
    this.seenEntries.set(child, child.manager.getEntryCount());
    this.notify();
  }

  private save(child: Child): void {
    child.manager.appendCustomEntry(CHILD_STATE, Object.fromEntries(
      ["id", "parentId", "persona", "sessionFile", "status", "error", "elapsedMs", "startedAt", "finishedAt", "lastToolAt"]
        .map((field) => [field, child[field as keyof ChildState]]),
    ));
    this.changed(child);
  }

  private recreateChildSession(ctx: ExtensionContext, stored: ChildIndex): SessionManager {
    const fresh = SessionManager.create(ctx.cwd, dirname(stored.sessionFile), { id: stored.id, parentSession: ctx.sessionManager.getSessionFile() });
    const header = fresh.getHeader();
    const path = fresh.getSessionFile();
    if (!header || !path) return fresh;
    atomicWriteFileSync(path, `${JSON.stringify(header)}\n`);
    return SessionManager.open(path, dirname(path));
  }

  private childStateFromBranch(stored: ChildIndex, branch: readonly unknown[]): ChildState {
    const latestEntry = branch.findLast((entry) => customEntryOf(entry, CHILD_STATE) !== undefined);
    const latest = latestEntry === undefined ? undefined : customEntryOf(latestEntry, CHILD_STATE)?.data;
    const state: ChildState = isChildState(latest) ? { ...latest } : { ...stored, status: "idle" };
    if (state.status === "running") {
      Object.assign(state, { status: "interrupted", finishedAt: entryTimestamp(branch.at(-1)) || state.startedAt });
    } else if (state.status !== "idle" && state.finishedAt === undefined) {
      state.finishedAt = entryTimestamp(branch.at(-1)) || state.startedAt;
    }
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
      try { existing.session.dispose(); } catch { /* session disposal is best effort */ }
      existing.session = undefined;
    }
    const keep = new Set(["manager", "session", "streaming", "run", "revision"]);
    for (const key of Object.keys(existing)) {
      if (!(key in state) && !keep.has(key)) delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, state, { sessionFile, manager, streaming: undefined });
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
    for (const stored of indexes.values()) {
      const existing = previous.get(stored.id);
      if (existing && existing.sessionFile === stored.sessionFile && existing.manager.getSessionFile() === stored.sessionFile) {
        const manager = existing.manager;
        const count = manager.getEntryCount();
        if (existing.run || this.seenEntries.get(existing) === count) {
          this.seenEntries.set(existing, count);
          next.set(stored.id, existing);
          continue;
        }
        const state = this.childStateFromBranch(stored, manager.getBranch());
        this.adoptChild(existing, state, stored.sessionFile, manager);
        this.seenEntries.set(existing, count);
        next.set(stored.id, existing);
        continue;
      }
      const manager = existsSync(stored.sessionFile)
        ? SessionManager.open(stored.sessionFile, dirname(stored.sessionFile))
        : this.recreateChildSession(ctx, stored);
      const sessionFile = manager.getSessionFile()!;
      if (sessionFile !== stored.sessionFile) {
        this.pi.appendEntry(CHILD_STATE, { id: stored.id, parentId: stored.parentId, persona: stored.persona, sessionFile });
      }
      const state = this.childStateFromBranch(stored, manager.getBranch());
      const child = existing ?? { ...state, sessionFile, manager, revision: 1 };
      if (existing) this.adoptChild(existing, state, sessionFile, manager);
      next.set(stored.id, child);
      this.seenEntries.set(child, manager.getEntryCount());
    }
    for (const [id, child] of previous) {
      if (next.has(id)) continue;
      if (child.session) {
        try { child.session.dispose(); } catch { /* session disposal is best effort */ }
        child.session = undefined;
      }
      if (child.run) void child.run.cancel().catch(() => {});
    }
    this.children = next;
    this.notify();
  }

  async delegate(task: Task, personas: Persona[], signal?: AbortSignal): Promise<ChildResult> {
    if (this.closing || signal?.aborted) throw new Error(this.closing ? "subagent session is closing" : "delegation interrupted");
    let child = this.children.get(task.id);
    if (!child) {
      if (!task.persona || !task.task?.trim()) throw new Error(`new subagent ${task.id} needs persona and task`);
      if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?$/.test(task.id)) {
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
            try { this.save(child); } catch { this.changed(child); }
          }
          break;
        }
        if (aborted() || closing()) break;
        if (attempt.taskSent) pendingTask = undefined;
        this.begin(child);
        attempt = await this.run(child, pendingTask, controller.signal);
        delay = Math.min(RETRY_MAX_DELAY_MS, delay * 2);
      }
      return {
        id: child.id,
        persona: child.persona.name,
        status: child.status,
        output: child.error || attempt.outcome.output,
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
    const loader = findParentLoader(ctx) ?? findParentLoader(this.pi);
    const options = promptOptionsOf(ctx) ?? this.parentPromptOptions;
    const result: ParentComposition = {};
    if (loader) {
      const loaded = attempt(() => loader.getExtensions?.());
      if (loaded && Array.isArray(loaded.extensions)) {
        const paths: string[] = [];
        for (const extension of loaded.extensions) {
          if (isOwnExtension(extension.resolvedPath, extension.sourceInfo)) continue;
          const path = extension.resolvedPath || extension.path;
          if (!path || path.startsWith("<")) continue;
          paths.push(path);
        }
        result.extensionPaths = [...new Set(paths)];
        result.exactExtensions = true;
        const factories = readExtensionFactories(loader);
        if (factories.length > 0) result.extensionFactories = factories;
      }
      const skills = attempt(() => loader.getSkills?.())?.skills;
      if (Array.isArray(skills)) result.skills = cloneSkills(skills);
      const prompts = attempt(() => loader.getPrompts?.())?.prompts;
      if (Array.isArray(prompts)) result.prompts = clonePrompts(prompts);
      const agentsFiles = attempt(() => loader.getAgentsFiles?.())?.agentsFiles;
      if (Array.isArray(agentsFiles)) result.contextFiles = agentsFiles.map((file) => ({ ...file }));
      const systemPrompt = attempt(() => loader.getSystemPrompt?.());
      if (systemPrompt !== undefined) result.systemPrompt = systemPrompt;
      const appendSystemPrompt = attempt(() => loader.getAppendSystemPrompt?.());
      if (Array.isArray(appendSystemPrompt)) result.appendSystemPrompt = [...appendSystemPrompt];
      const settingsManager = (loader as unknown as Record<string, unknown>).settingsManager;
      if (isRecord(settingsManager) && typeof settingsManager.getSettings === "function") {
        const settings = attempt(() => (settingsManager.getSettings as () => unknown).call(settingsManager));
        if (isRecord(settings)) result.settings = settings;
        if (typeof settingsManager.isProjectTrusted === "function") {
          const trusted = attempt(() => (settingsManager.isProjectTrusted as () => unknown).call(settingsManager));
          if (typeof trusted === "boolean") result.projectTrusted = trusted;
        }
      }
    }
    const allTools = hostCall(ctx, this.pi, "getAllTools");
    if (!result.exactExtensions) {
      const paths = new Set<string>();
      if (Array.isArray(allTools)) {
        for (const tool of allTools) if (isRecord(tool)) extensionPathFromInfo(tool.sourceInfo, ctx.cwd, paths);
      }
      const commands = hostCall(ctx, this.pi, "getCommands");
      if (Array.isArray(commands)) {
        for (const command of commands) {
          if (isRecord(command) && command.source === "extension") extensionPathFromInfo(command.sourceInfo, ctx.cwd, paths);
        }
      }
      if (paths.size > 0) result.extensionPaths = [...paths];
    }
    if (options) {
      if (result.contextFiles === undefined && Array.isArray(options.contextFiles)) {
        result.contextFiles = options.contextFiles.map((file) => ({ ...file }));
      }
      if (result.skills === undefined && Array.isArray(options.skills)) result.skills = cloneSkills(options.skills);
      if (result.systemPrompt === undefined && typeof options.customPrompt === "string") result.systemPrompt = options.customPrompt;
      if (result.appendSystemPrompt === undefined && typeof options.appendSystemPrompt === "string") {
        result.appendSystemPrompt = options.appendSystemPrompt ? [options.appendSystemPrompt] : [];
      }
    }
    if (Array.isArray(allTools)) {
      const names = allTools.flatMap((tool) => isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []);
      result.allowedTools = [...new Set(names)];
    }
    const activeTools = hostCall(ctx, this.pi, "getActiveTools");
    if (Array.isArray(activeTools)) result.activeTools = [...new Set(activeTools.filter((name): name is string => typeof name === "string"))];
    if (result.allowedTools === undefined && Array.isArray(options?.selectedTools)) result.allowedTools = [...options.selectedTools];
    if (result.activeTools === undefined && Array.isArray(options?.selectedTools)) result.activeTools = [...options.selectedTools];
    if (result.allowedTools === undefined && result.activeTools !== undefined) result.allowedTools = [...result.activeTools];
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
    const settingsManager = SettingsManager.inMemory(
      { ...(parent.settings ?? this.pi.getSettings()), cacheWarming: "off" },
      { projectTrusted: parent.projectTrusted ?? ctx.isProjectTrusted() },
    );
    const loaderOptions: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), settingsManager,
      extensionFactories: [...(parent.extensionFactories ?? []), (pi) => composition.install(pi, usePromptPipeline(pi))],
    };
    if (parent.exactExtensions) {
      loaderOptions.noExtensions = true;
      loaderOptions.additionalExtensionPaths = parent.extensionPaths ?? [];
    } else {
      if (parent.extensionPaths && parent.extensionPaths.length > 0) loaderOptions.additionalExtensionPaths = parent.extensionPaths;
      loaderOptions.extensionsOverride = (base) => ({
        ...base,
        extensions: base.extensions.filter((extension) => !composition.excludes(extension.resolvedPath, extension.sourceInfo)),
      });
    }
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
    const prompts = parent.prompts;
    if (prompts) {
      loaderOptions.noPromptTemplates = true;
      loaderOptions.promptsOverride = () => ({ prompts, diagnostics: [] });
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
    this.runtime ??= ModelRuntime.create({ authPath: hostAuthPath(), modelsPath: hostModelsPath() }).catch((error: unknown) => {
      this.runtime = undefined;
      throw error;
    });
    const runtime = await this.runtime;
    const registry = this.context().modelRegistry;
    for (const id of registry.getRegisteredProviderIds()) {
      const native = registry.getRegisteredNativeProvider(id);
      const config = registry.getRegisteredProviderConfig(id);
      const previous = this.providers.get(id);
      if (previous && previous.native === native && previous.config === config) continue;
      if (native) runtime.registerNativeProvider(native);
      else if (config) runtime.registerProvider(id, config);
      this.providers.set(id, { native, config });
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
        child.error = error.error;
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

  private async run(child: Child, task: string | undefined, signal: AbortSignal): Promise<RunAttempt> {
    let outcome: RunOutcome = { status: "done", output: "" };
    let retryable = false;
    let taskSent = false;
    const entryCount = child.manager.getEntryCount();
    try {
      signal.throwIfAborted();
      const session = await this.open(child);
      signal.throwIfAborted();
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
      outcome = { status: "error", error: caught instanceof Error ? caught.message : String(caught), output: "" };
    } finally {
      child.error = outcome.status === "error" && !signal.aborted ? outcome.error : child.error;
      child.status = child.status === "paused" ? "paused" : signal.aborted ? "interrupted" : outcome.status;
      const finishedAt = child.status === "paused" && child.finishedAt !== undefined ? child.finishedAt : Date.now();
      Object.assign(child, { streaming: undefined, finishedAt });
      this.save(child);
    }
    return { outcome, retryable, taskSent };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.composition = undefined;
    await Promise.all(this.list().map(async (child) => {
      const run = child.run;
      if (run) await run.cancel().catch(() => {}).then(() => run.result.catch(() => {}));
      try { child.session?.dispose(); } catch { /* session disposal is best effort */ }
      child.session = undefined;
    }));
  }
}
