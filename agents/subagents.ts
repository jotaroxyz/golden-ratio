import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { dataDir } from "../config.ts";
import { isRecord } from "../util.ts";
import type { Persona } from "./personas.ts";
import { blockedToolReason, PERSONA_SECTION, personaPromptSection, personaToolSelection, SUBAGENT_BLOCKED_TOOLS } from "./policy.ts";

export const CHILD_STATE = "golden-ratio:subagent";
const WAKE = "golden-ratio:wake";
const ownExtension = resolve(dirname(fileURLToPath(import.meta.url)), "index.ts");

export interface ChildState {
  id: string;
  parentId: string;
  persona: Persona;
  sessionFile: string;
  status: "idle" | "running" | "done" | "paused" | "interrupted" | "error";
  error?: string;
  elapsedMs?: number;
  startedAt?: number;
  finishedAt?: number;
  lastToolAt?: number;
}

type ChildIndex = Pick<ChildState, "id" | "parentId" | "persona" | "sessionFile">;
const CHILD_STATUSES: ReadonlySet<unknown> = new Set(["idle", "running", "done", "paused", "interrupted", "error"]);

const isChildState = (value: unknown): value is ChildState =>
  isRecord(value)
  && typeof value.id === "string" && typeof value.parentId === "string" && typeof value.sessionFile === "string"
  && isRecord(value.persona) && typeof value.persona.name === "string"
  && CHILD_STATUSES.has(value.status);

const childIndexOf = (value: unknown): ChildIndex | undefined =>
  isRecord(value) && typeof value.id === "string" && typeof value.parentId === "string"
  && typeof value.sessionFile === "string" && isRecord(value.persona) && typeof value.persona.name === "string"
    ? { id: value.id, parentId: value.parentId, persona: value.persona as unknown as Persona, sessionFile: value.sessionFile }
    : undefined;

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
  private closing = false;

  constructor(private pi: ExtensionAPI, private context: () => ExtensionContext) {}

  list(): Child[] { return [...this.children.values()]; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(child: Child): void {
    child.revision++;
    for (const listener of this.listeners) listener();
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
      if (entry.type !== "custom" || entry.customType !== CHILD_STATE) continue;
      const index = childIndexOf(entry.data);
      if (!index) continue;
      sessionId ??= ctx.sessionManager.getSessionId();
      if (index.parentId === sessionId) indexes.set(index.id, index);
    }
    for (const stored of indexes.values()) {
      const manager = existsSync(stored.sessionFile)
        ? SessionManager.open(stored.sessionFile, dirname(stored.sessionFile))
        : SessionManager.create(ctx.cwd, dirname(stored.sessionFile), { id: stored.id, parentSession: ctx.sessionManager.getSessionFile() });
      const branch = manager.getBranch();
      const latest = branch.findLast((entry) => entry.type === "custom" && entry.customType === CHILD_STATE);
      const state: ChildState = latest?.type === "custom" && isChildState(latest.data)
        ? { ...latest.data }
        : { id: stored.id, parentId: stored.parentId, persona: stored.persona, sessionFile: stored.sessionFile, status: "idle" };
      if (state.status === "running") {
        state.status = "interrupted";
        state.finishedAt = Date.parse(branch.at(-1)?.timestamp ?? "") || state.startedAt;
      }
      if (state.lastToolAt === undefined) {
        const tool = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some((part) => part.type === "toolCall"));
        if (tool?.type === "message" && tool.message.role === "assistant") state.lastToolAt = tool.message.timestamp;
      }
      this.children.set(state.id, { ...state, sessionFile: manager.getSessionFile()!, manager, revision: 0 });
    }
  }

  delegate(task: Task, personas: Persona[], signal?: AbortSignal): Promise<ChildResult> {
    if (this.closing) return Promise.reject(new Error("subagent session is closing"));
    if (signal?.aborted) return Promise.reject(new Error("delegation interrupted"));
    let child = this.children.get(task.id);
    if (!child) {
      if (!task.persona || !task.task?.trim()) return Promise.reject(new Error(`new subagent ${task.id} needs persona and task`));
      if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?$/.test(task.id)) return Promise.reject(new Error("id must start and end with a letter or digit and contain only letters, digits, dots, hyphens, or underscores"));
      const persona = personas.find((candidate) => candidate.name === task.persona && candidate.mode !== "agent");
      if (!persona) return Promise.reject(new Error(`unknown subagent persona: ${task.persona}`));
      const ctx = this.context();
      const parentId = ctx.sessionManager.getSessionId();
      const directory = join(dataDir(), "subagents", createHash("sha256").update(parentId).digest("hex"));
      const manager = SessionManager.create(ctx.cwd, directory, { id: task.id, parentSession: ctx.sessionManager.getSessionFile() });
      child = {
        id: task.id, parentId, persona, manager, sessionFile: manager.getSessionFile()!,
        status: "idle", revision: 0,
      };
      this.children.set(task.id, child);
      this.save(child);
      this.indexParent(child);
    }
    if (task.persona && task.persona !== child.persona.name) return Promise.reject(new Error(`${task.id} already uses persona ${child.persona.name}`));
    if (child.status === "paused") return Promise.reject(new Error(`${task.id} is paused by the user; only manual resume in /subagents can release it`));
    return this.start(child, task.task, signal);
  }

  resume(child: Child, task: string): Promise<ChildResult> {
    if (child.run) return Promise.reject(new Error(`${child.id} is running`));
    return this.start(child, task);
  }

  async interrupt(child: Child): Promise<void> {
    const run = child.run;
    if (!run) return;
    child.status = "paused";
    this.save(child);
    await run.cancel();
  }

  private start(child: Child, task?: string, signal?: AbortSignal): Promise<ChildResult> {
    if (child.run) return Promise.reject(new Error(`${child.id} is already running`));
    if (this.closing) return Promise.reject(new Error("subagent session is closing"));
    child.status = "running";
    child.error = undefined;
    child.elapsedMs = elapsedTime(child);
    child.startedAt = Date.now();
    child.finishedAt = undefined;
    const controller = new AbortController();
    const cancel = async () => {
      controller.abort();
      child.session?.clearQueue();
      await child.session?.abort();
    };
    const abort = () => { void cancel(); };
    signal?.addEventListener("abort", abort, { once: true });
    const result = Promise.resolve().then(() => this.run(child, task, controller.signal)).finally(() => {
      signal?.removeEventListener("abort", abort);
      child.run = undefined;
      this.changed(child);
    });
    child.run = { result, cancel };
    this.save(child);
    if (signal?.aborted) abort();
    return result;
  }

  private async getRuntime(): Promise<ModelRuntime> {
    this.runtime ??= ModelRuntime.create({ authPath: join(getAgentDir(), "auth.json"), modelsPath: join(getAgentDir(), "models.json") });
    const runtime = await this.runtime;
    const registry = this.context().modelRegistry;
    for (const id of registry.getRegisteredProviderIds()) {
      const native = registry.getRegisteredNativeProvider(id);
      const config = registry.getRegisteredProviderConfig(id);
      if (native) runtime.registerNativeProvider(native);
      else if (config) runtime.registerProvider(id, config);
    }
    return runtime;
  }

  private async open(child: Child): Promise<AgentSession> {
    if (child.session) return child.session;
    const ctx = this.context();
    const settingsManager = SettingsManager.inMemory({ ...this.pi.getSettings(), cacheWarming: "off" }, { projectTrusted: ctx.isProjectTrusted() });
    const resources = new DefaultResourceLoader({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), settingsManager,
      extensionsOverride: (base) => ({ ...base, extensions: base.extensions.filter((extension) => resolve(extension.resolvedPath) !== ownExtension) }),
      extensionFactories: [(pi) => {
        pi.on("context", (event) => ({ messages: event.messages.filter((message) => message.role !== "custom" || message.customType !== WAKE) }));
        pi.on("before_agent_start", (event) => {
          event.systemPromptOptions.sections[PERSONA_SECTION] = personaPromptSection(
            child.persona, "you are a subagent. complete the assigned task without delegating to other agents.",
          );
          const tools = personaToolSelection(child.persona, true);
          if (tools) event.systemPromptOptions.selectedTools = tools;
        });
        pi.on("tool_call", (event) => {
          const reason = blockedToolReason(child.persona, event.toolName, event.input, true);
          if (reason) return { block: true, reason };
        });
      }],
    });
    await resources.reload();
    if (resources.getExtensions().errors.length) {
      throw new Error(resources.getExtensions().errors.map((error) => `${error.path}: ${error.error}`).join("\n"));
    }
    const { session } = await createAgentSession({
      cwd: child.manager.getCwd(), agentDir: getAgentDir(), resourceLoader: resources, settingsManager,
      modelRuntime: await this.getRuntime(), model: ctx.model, thinkingLevel: ctx.thinkingLevel,
      sessionManager: child.manager, tools: child.persona.tools ?? undefined, excludeTools: [...SUBAGENT_BLOCKED_TOOLS],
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
        this.save(child);
      }
      if (event.type === "message_start" || event.type === "message_update") {
        if (event.message.role === "assistant") child.streaming = event.message;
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
      const last = child.manager.getEntries().slice(entryCount)
        .flatMap((entry) => entry.type === "message" ? [entry.message] : [])
        .findLast((message) => message.role === "assistant");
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
    await Promise.all(this.list().map(async (child) => {
      const run = child.run;
      await run?.cancel();
      await run?.result;
      child.session?.dispose();
      child.session = undefined;
    }));
    this.listeners.clear();
  }
}
