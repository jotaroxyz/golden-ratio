import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { hostAuthPath, hostModelsPath, subagentDir } from "../paths.ts";
import {
  ASSISTANT_ROLE, CHILD_STATE, WAKE, childIndexOf, customEntryOf, entryTimestamp, isChildState,
  isMessageEntry, lastCustomEntryData, type ChildIndex, type ChildState,
} from "../session.ts";
import { usePromptPipeline } from "../prompt.ts";
import type { Persona } from "./personas.ts";
import { subagentComposition } from "./policy.ts";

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

export function elapsedTime(child: Pick<ChildState, "elapsedMs" | "startedAt" | "finishedAt">, now = Date.now()): number {
  return (child.elapsedMs ?? 0) + (child.startedAt === undefined ? 0 : Math.max(0, (child.finishedAt ?? now) - child.startedAt));
}

export class Subagents {
  private children = new Map<string, Child>();
  private listeners = new Set<() => void>();
  private runtime?: Promise<ModelRuntime>;
  private providers = new Map<string, { native: unknown; config: unknown }>();
  private closing = false;

  constructor(
    private pi: ExtensionAPI,
    private context: () => ExtensionContext,
    private autoResume: () => boolean = () => false,
  ) {}

  list(): Child[] { return [...this.children.values()]; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private changed(child: Child): void {
    child.revision++;
    for (const listener of this.listeners) try { listener(); } catch { /* a window listener must not block state updates. */ }
  }

  private save(child: Child): void {
    child.manager.appendCustomEntry(CHILD_STATE, Object.fromEntries(
      ["id", "parentId", "persona", "sessionFile", "status", "error", "elapsedMs", "startedAt", "finishedAt", "lastToolAt"]
        .map((field) => [field, child[field as keyof ChildState]]),
    ));
    this.changed(child);
  }

  restore(): void {
    const ctx = this.context();
    this.closing = false;
    this.children.clear();
    const indexes = new Map<string, ChildIndex>();
    let sessionId: string | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      const index = childIndexOf(customEntryOf(entry, CHILD_STATE)?.data);
      if (index && (sessionId ??= ctx.sessionManager.getSessionId()) === index.parentId) indexes.set(index.id, index);
    }
    for (const stored of indexes.values()) {
      const manager = existsSync(stored.sessionFile)
        ? SessionManager.open(stored.sessionFile, dirname(stored.sessionFile))
        : SessionManager.create(ctx.cwd, dirname(stored.sessionFile), { id: stored.id, parentSession: ctx.sessionManager.getSessionFile() });
      const branch = manager.getBranch();
      const latest = lastCustomEntryData(branch, CHILD_STATE);
      const state: ChildState = isChildState(latest) ? { ...latest } : { ...stored, status: "idle" };
      if (state.status === "running") Object.assign(state, { status: "interrupted", finishedAt: entryTimestamp(branch.at(-1)) || state.startedAt });
      const toolEntry = state.lastToolAt === undefined
        ? branch.findLast((item) => isMessageEntry(item) && item.message.role === ASSISTANT_ROLE
          && item.message.content.some((part) => part.type === "toolCall"))
        : undefined;
      if (isMessageEntry(toolEntry)) state.lastToolAt = toolEntry.message.timestamp;
      this.children.set(state.id, { ...state, sessionFile: manager.getSessionFile()!, manager, revision: 0 });
    }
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
    child.status = "paused";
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
      // Failed runs resume automatically until one succeeds, the user pauses, or the subagent closes.
      let outcome = await this.run(child, task, controller.signal);
      while (outcome.status === "error" && !controller.signal.aborted && !this.closing && this.autoResume()) {
        this.begin(child);
        outcome = await this.run(child, undefined, controller.signal);
      }
      return outcome;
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

  private async open(child: Child): Promise<AgentSession> {
    if (child.session) return child.session;
    const ctx = this.context();
    const settingsManager = SettingsManager.inMemory({ ...this.pi.getSettings(), cacheWarming: "off" }, { projectTrusted: ctx.isProjectTrusted() });
    const composition = subagentComposition(child.persona);
    const resources = new DefaultResourceLoader({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), settingsManager,
      extensionsOverride(base) { return { ...base, extensions: base.extensions.filter((extension) => !composition.excludes(extension.resolvedPath)) }; },
      extensionFactories: [(pi) => composition.install(pi, usePromptPipeline(pi))],
    });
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
    const session = (await createAgentSession({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), resourceLoader: resources, settingsManager,
      modelRuntime: runtime, model: ctx.model, thinkingLevel: ctx.thinkingLevel, sessionManager: child.manager,
      tools: child.persona.tools ?? undefined, excludeTools: [...composition.excludedTools],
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
        try { this.save(child); } catch { this.changed(child); }
      } else {
        if ((event.type === "message_start" || event.type === "message_update") && event.message.role === ASSISTANT_ROLE) child.streaming = event.message;
        else if (event.type === "message_end") child.streaming = undefined;
        this.changed(child);
      }
    });
    return session;
  }

  private async run(child: Child, task: string | undefined, signal: AbortSignal): Promise<ChildResult> {
    let outcome: RunOutcome = { status: "done", output: "" };
    const entryCount = child.manager.getEntryCount();
    try {
      signal.throwIfAborted();
      const session = await this.open(child);
      signal.throwIfAborted();
      if (task?.trim()) await session.prompt(task, { expandPromptTemplates: false, source: "extension" });
      else await session.sendCustomMessage({ customType: WAKE, content: "", display: false }, { triggerTurn: true });
      const last = child.manager.getEntries()
        .slice(entryCount)
        .filter(isMessageEntry)
        .findLast((item) => item.message.role === ASSISTANT_ROLE)?.message as AssistantMessage | undefined;
      const output = last ? last.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") : "";
      outcome = { status: "done", output };
      if (last?.stopReason === "error") outcome = { status: "error", error: last.errorMessage || "subagent request failed", output };
      else if (last?.stopReason === "aborted") outcome = { status: "interrupted", output };
    } catch (caught) {
      outcome = { status: "error", error: caught instanceof Error ? caught.message : String(caught), output: "" };
    } finally {
      child.error = outcome.status === "error" && !signal.aborted ? outcome.error : child.error;
      child.status = child.status === "paused" ? "paused" : signal.aborted ? "interrupted" : outcome.status;
      Object.assign(child, { streaming: undefined, finishedAt: Date.now() });
      this.save(child);
    }
    return { id: child.id, persona: child.persona.name, status: child.status, output: child.error || outcome.output, sessionFile: child.sessionFile };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.list().map(async (child) => {
      const run = child.run;
      if (run) await run.cancel().catch(() => {}).then(() => run.result.catch(() => {}));
      try { child.session?.dispose(); } catch { /* session disposal is best effort */ }
      child.session = undefined;
    })).finally(this.listeners.clear.bind(this.listeners));
  }
}
