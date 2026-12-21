import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { hostAuthPath, hostModelsPath, subagentDir } from "../paths.ts";
import {
  ASSISTANT_ROLE, CHILD_STATE, WAKE, childIndexOf, customEntryOf, entryTimestamp, isChildState, isMessageEntry, lastCustomEntryData,
  type ChildIndex, type ChildState,
} from "../session.ts";
export { CHILD_STATE };
export type { ChildState };
import { usePromptPipeline } from "../prompt.ts";
import type { Persona } from "./personas.ts";
import { subagentComposition } from "./policy.ts";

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

const textContent = (message: AssistantMessage) => message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

export class Subagents {
  private children = new Map<string, Child>();
  private listeners = new Set<() => void>();
  private runtime?: Promise<ModelRuntime>;
  private providers = new Map<string, { native: unknown; config: unknown }>();
  private closing = false;

  constructor(private pi: ExtensionAPI, private context: () => ExtensionContext, private autoResume: () => boolean = () => false) {}

  list(): Child[] { return [...this.children.values()]; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(child: Child): void {
    child.revision++;
    for (const listener of this.listeners) {
      try { listener(); } catch {}
    }
  }

  private save(child: Child): void {
    const state: ChildState = {
      id: child.id, parentId: child.parentId, persona: child.persona, sessionFile: child.sessionFile,
      status: child.status, error: child.error,
      elapsedMs: child.elapsedMs, startedAt: child.startedAt, finishedAt: child.finishedAt, lastToolAt: child.lastToolAt,
    };
    child.manager.appendCustomEntry(CHILD_STATE, state);
    this.changed(child);
  }

  private indexParent(child: Child): void {
    if (this.closing) return;
    const index: ChildIndex = { id: child.id, parentId: child.parentId, persona: child.persona, sessionFile: child.sessionFile };
    this.pi.appendEntry(CHILD_STATE, index);
  }

  restore(): void {
    const ctx = this.context();
    this.closing = false;
    this.children.clear();
    const indexes = new Map<string, ChildIndex>();
    let sessionId: string | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      const custom = customEntryOf(entry, CHILD_STATE);
      if (!custom) continue;
      const index = childIndexOf(custom.data);
      if (!index) continue;
      sessionId ??= ctx.sessionManager.getSessionId();
      if (index.parentId === sessionId) indexes.set(index.id, index);
    }
    for (const stored of indexes.values()) {
      const manager = existsSync(stored.sessionFile)
        ? SessionManager.open(stored.sessionFile, dirname(stored.sessionFile))
        : SessionManager.create(ctx.cwd, dirname(stored.sessionFile), { id: stored.id, parentSession: ctx.sessionManager.getSessionFile() });
      const branch = manager.getBranch();
      const latest = lastCustomEntryData(branch, CHILD_STATE);
      const state: ChildState = isChildState(latest)
        ? { ...latest }
        : { id: stored.id, parentId: stored.parentId, persona: stored.persona, sessionFile: stored.sessionFile, status: "idle" };
      if (state.status === "running") {
        state.status = "interrupted";
        state.finishedAt = entryTimestamp(branch.at(-1)) || state.startedAt;
      }
      if (state.lastToolAt === undefined) {
        for (let index = branch.length - 1; index >= 0; index--) {
          const entry = branch[index];
          if (!isMessageEntry(entry)) continue;
          const message = entry.message;
          if (message.role !== ASSISTANT_ROLE || !message.content.some((part) => part.type === "toolCall")) continue;
          state.lastToolAt = message.timestamp;
          break;
        }
      }
      this.children.set(state.id, { ...state, sessionFile: manager.getSessionFile()!, manager, revision: 0 });
    }
  }

  async delegate(task: Task, personas: Persona[], signal?: AbortSignal): Promise<ChildResult> {
    if (this.closing) throw new Error("subagent session is closing");
    if (signal?.aborted) throw new Error("delegation interrupted");
    let child = this.children.get(task.id);
    if (!child) {
      if (!task.persona || !task.task?.trim()) throw new Error(`new subagent ${task.id} needs persona and task`);
      if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?$/.test(task.id)) throw new Error("id must start and end with a letter or digit and contain only letters, digits, dots, hyphens, or underscores");
      const persona = personas.find((candidate) => candidate.name === task.persona && candidate.mode !== "agent");
      if (!persona) throw new Error(`unknown subagent persona: ${task.persona}`);
      const ctx = this.context();
      const parentId = ctx.sessionManager.getSessionId();
      const directory = subagentDir(parentId);
      const manager = SessionManager.create(ctx.cwd, directory, { id: task.id, parentSession: ctx.sessionManager.getSessionFile() });
      child = {
        id: task.id, parentId, persona, manager, sessionFile: manager.getSessionFile()!,
        status: "idle", revision: 0,
      };
      this.children.set(task.id, child);
      this.save(child);
      this.indexParent(child);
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
    if (child.run) throw new Error(`${child.id} is already running`);
    if (this.closing) throw new Error("subagent session is closing");
    this.prepare(child);
    const controller = new AbortController();
    const cancel = async () => {
      controller.abort();
      child.session?.clearQueue();
      await child.session?.abort();
    };
    const abort = () => { void cancel().catch(() => {}); };
    try {
      this.save(child);
    } catch (error) {
      child.error = error instanceof Error ? error.message : String(error);
      child.status = "error";
      child.finishedAt = Date.now();
      this.changed(child);
      throw error;
    }
    signal?.addEventListener("abort", abort, { once: true });
    const result = Promise.resolve().then(() => this.runUntilSettled(child, task, controller.signal)).finally(() => {
      signal?.removeEventListener("abort", abort);
      child.run = undefined;
      this.changed(child);
    });
    child.run = { result, cancel };
    if (signal?.aborted) abort();
    return result;
  }

  private prepare(child: Child): void {
    child.status = "running";
    child.error = undefined;
    child.elapsedMs = elapsedTime(child);
    child.startedAt = Date.now();
    child.finishedAt = undefined;
  }

  /** Failed runs resume automatically until one succeeds, the user pauses, or the subagent closes. */
  private async runUntilSettled(child: Child, task: string | undefined, signal: AbortSignal): Promise<ChildResult> {
    let result = await this.run(child, task, signal);
    while (result.status === "error" && !signal.aborted && !this.closing && this.autoResume()) {
      this.prepare(child);
      try {
        this.save(child);
      } catch (error) {
        child.error = error instanceof Error ? error.message : String(error);
        child.status = "error";
        child.finishedAt = Date.now();
        throw error;
      }
      result = await this.run(child, undefined, signal);
    }
    return result;
  }

  private async getRuntime(): Promise<ModelRuntime> {
    if (!this.runtime) {
      this.runtime = ModelRuntime.create({ authPath: hostAuthPath(), modelsPath: hostModelsPath() }).catch((error: unknown) => {
        this.runtime = undefined;
        throw error;
      });
    }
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
    return runtime;
  }

  private async open(child: Child): Promise<AgentSession> {
    if (child.session) return child.session;
    const ctx = this.context();
    const settingsManager = SettingsManager.inMemory({ ...this.pi.getSettings(), cacheWarming: "off" }, { projectTrusted: ctx.isProjectTrusted() });
    const composition = subagentComposition(child.persona);
    const resources = new DefaultResourceLoader({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), settingsManager,
      extensionsOverride: (base) => ({ ...base, extensions: base.extensions.filter((extension) => !composition.excludes(extension.resolvedPath)) }),
      extensionFactories: [(pi) => { composition.install(pi, usePromptPipeline(pi)); }],
    });
    await resources.reload();
    if (resources.getExtensions().errors.length) {
      throw new Error(resources.getExtensions().errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
    }
    const { session } = await createAgentSession({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), resourceLoader: resources, settingsManager,
      modelRuntime: await this.getRuntime(), model: ctx.model, thinkingLevel: ctx.thinkingLevel,
      sessionManager: child.manager, tools: child.persona.tools ?? undefined, excludeTools: [...composition.excludedTools],
    });
    child.session = session;
    try {
      await session.bindExtensions({ mode: "json", onError: (error) => { child.error = error.error; this.changed(child); } });
    } catch (error) {
      session.dispose();
      child.session = undefined;
      throw error;
    }
    session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        child.lastToolAt = Date.now();
        try { this.save(child); } catch { this.changed(child); }
        return;
      }
      if (event.type === "message_start" || event.type === "message_update") {
        if (event.message.role === ASSISTANT_ROLE) child.streaming = event.message;
      } else if (event.type === "message_end") {
        child.streaming = undefined;
      }
      this.changed(child);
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
      const entries = child.manager.getEntries();
      let last: AssistantMessage | undefined;
      for (let index = entries.length - 1; index >= entryCount; index--) {
        const entry = entries[index];
        if (!entry || !isMessageEntry(entry)) continue;
        const message = entry.message;
        if (message.role !== ASSISTANT_ROLE) continue;
        last = message;
        break;
      }
      const output = last ? textContent(last) : "";
      outcome = last?.stopReason === "error"
        ? { status: "error", error: last.errorMessage || "subagent request failed", output }
        : { status: last?.stopReason === "aborted" ? "interrupted" : "done", output };
    } catch (error) {
      outcome = { status: "error", error: error instanceof Error ? error.message : String(error), output: "" };
    } finally {
      if (outcome.status === "error" && !signal.aborted) child.error = outcome.error;
      child.status = child.status === "paused" ? "paused" : signal.aborted ? "interrupted" : outcome.status;
      child.streaming = undefined;
      child.finishedAt = Date.now();
      this.save(child);
    }
    return {
      id: child.id, persona: child.persona.name, status: child.status,
      output: child.error || outcome.output, sessionFile: child.sessionFile,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      await Promise.all(this.list().map(async (child) => {
        const run = child.run;
        if (run) {
          await run.cancel().catch(() => {});
          await run.result.catch(() => {});
        }
        try { child.session?.dispose(); } catch {}
        child.session = undefined;
      }));
    } finally {
      this.listeners.clear();
    }
  }
}
