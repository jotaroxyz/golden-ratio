import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPromptPipeline, type PromptPipeline } from "./prompt.ts";
import { sessionMetrics } from "./session.ts";

type SessionMode = ExtensionContext["mode"];
type SessionModel = ExtensionContext["model"];

export interface SessionSnapshot {
  active: boolean;
  tracking: boolean;
  working: boolean;
  interactive: boolean;
  sessionId: string;
  sessionName: string;
  sessionFile?: string;
  sessionDir: string;
  cwd: string;
  mode: SessionMode;
  model?: SessionModel;
  modelId: string;
  provider: string;
  thinking: string;
  startedAt: number;
  lastActivity: number;
  elapsedMs: number;
  turns: number;
}

export interface SessionFactEvents {
  session_start: { ctx: ExtensionContext };
  session_shutdown: { ctx: ExtensionContext | undefined; finalized: boolean };
  input: { source: "interactive" | "rpc" | "extension" };
  before_agent_start: { messageType: "user" | "custom"; ctx: ExtensionContext };
  agent_start: { ctx: ExtensionContext };
  agent_settled: { ctx: ExtensionContext; aborted: boolean; outcome: "done" | "failed"; checkpoint: boolean };
  turn_start: { ctx: ExtensionContext };
  turn_end: { ctx: ExtensionContext };
  message_end: { role: string; stopReason?: string };
  session_compact_failed: { willRetry: boolean; aborted: boolean };
  model_select: { model: SessionModel; ctx: ExtensionContext | undefined };
  thinking_level_select: { level: string; ctx: ExtensionContext | undefined };
  session_info_changed: { name: string | undefined; ctx: ExtensionContext | undefined };
}

type FactListener<K extends keyof SessionFactEvents> = (event: SessionFactEvents[K]) => void | Promise<void>;

export interface ContextMessage {
  role: string;
  stopReason?: string;
  customType?: string;
}

/**
 * The one model-context filter shared by the main auto-resume and child composition: failed
 * assistant responses and the listed synthetic custom messages never reach the provider.
 */
export function modelContextFilter(syntheticTypes: readonly string[] = []): (message: ContextMessage) => boolean {
  const synthetic = new Set(syntheticTypes);
  return (message) => !(message.role === "assistant" && message.stopReason === "error")
    && !(message.role === "custom" && typeof message.customType === "string" && synthetic.has(message.customType));
}

/**
 * Stable identity for a session lifetime. `key` derives from the session manager/session id,
 * never from a request context wrapper; `generation` advances whenever a session activates,
 * restarts, or switches. Async work captures this token and checks `isCurrent` afterwards.
 */
export interface SessionIdentity {
  readonly key: string;
  readonly generation: number;
}

/** Narrow read interface used by features that need to validate async work against the session. */
export interface SessionGuard {
  identity(): SessionIdentity;
  isCurrent(identity: SessionIdentity | undefined): boolean;
}

const managerTokens = new WeakMap<object, number>();
let nextManagerToken = 1;

/** Derive a stable session key from the session manager (or its session id), never the wrapper. */
export function sessionKey(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager as Partial<ExtensionContext["sessionManager"]> | undefined;
  if (manager && typeof manager === "object") {
    if (typeof manager.getSessionId === "function") {
      const id = manager.getSessionId();
      if (typeof id === "string" && id) return `id:${id}`;
    }
    let token = managerTokens.get(manager);
    if (token === undefined) {
      token = nextManagerToken++;
      managerTokens.set(manager, token);
    }
    return `manager:${token}`;
  }
  return "";
}

/** Shared session state and event fan-out, installed once per runtime by the composition root. */
export class SessionFacts implements SessionGuard {
  private readonly listeners: { [K in keyof SessionFactEvents]: Set<FactListener<K>> } = {
    session_start: new Set(),
    session_shutdown: new Set(),
    input: new Set(),
    before_agent_start: new Set(),
    agent_start: new Set(),
    agent_settled: new Set(),
    turn_start: new Set(),
    turn_end: new Set(),
    message_end: new Set(),
    session_compact_failed: new Set(),
    model_select: new Set(),
    thinking_level_select: new Set(),
    session_info_changed: new Set(),
  };
  private active = false;
  private disposed = false;
  private runStarted?: number;
  private elapsed = 0;
  private turns = 0;
  private failed = false;
  private currentContext?: ExtensionContext;
  private sessionId = "";
  private sessionName = "";
  private sessionKeyValue = "";
  private sessionGeneration = 0;
  private sessionFile?: string;
  private sessionDir = "";
  private cwd = "";
  private mode: SessionMode = "tui";
  private interactive = false;
  private model?: SessionModel;
  private thinking = "";
  private startedAt = 0;
  private lastActivity = 0;
  private readonly offs: (() => void)[] = [];

  constructor(private readonly pi: ExtensionAPI) {
    const track = (off: unknown): void => { if (typeof off === "function") this.offs.push(off as () => void); };
    track(pi.on("session_start", (_event, ctx) => this.handleSessionStart(ctx)));
    track(pi.on("session_shutdown", (_event, ctx) => this.handleSessionShutdown(ctx)));
    track(pi.on("input", (event) => {
      if (this.active && event.source !== "extension") this.lastActivity = Date.now();
      return this.emit("input", { source: event.source });
    }));
    track(pi.on("before_agent_start", (event, ctx) => {
      this.syncContext(ctx);
      return this.emit("before_agent_start", { messageType: event.messageType, ctx });
    }));
    track(pi.on("agent_start", (_event, ctx) => {
      this.syncContext(ctx);
      if (this.active && this.runStarted === undefined) {
        this.runStarted = Date.now();
        this.failed = false;
      }
      return this.emit("agent_start", { ctx });
    }));
    track(pi.on("turn_start", (_event, ctx) => {
      this.syncContext(ctx);
      if (!this.active) return;
      this.turns++;
      return this.emit("turn_start", { ctx });
    }));
    track(pi.on("turn_end", (_event, ctx) => {
      this.syncContext(ctx);
      return this.emit("turn_end", { ctx });
    }));
    track(pi.on("message_end", (event) => {
      if (event.message.role !== "assistant") return;
      this.failed = event.message.stopReason === "error";
      return this.emit("message_end", { role: event.message.role, stopReason: event.message.stopReason });
    }));
    track(pi.on("session_compact_failed", (event) => {
      if (!event.willRetry && !event.aborted) this.failed = true;
      return this.emit("session_compact_failed", { willRetry: event.willRetry, aborted: event.aborted });
    }));
    track(pi.on("model_select", (event, ctx?: ExtensionContext) => this.handleModelSelect(event.model, ctx)));
    track(pi.on("thinking_level_select", (event, ctx?: ExtensionContext) => this.handleThinkingSelect(event.level, ctx)));
    track(pi.on("session_info_changed", (event, ctx?: ExtensionContext) => {
      if (ctx !== undefined) this.syncContext(ctx);
      if (event.name !== undefined) this.sessionName = event.name;
      return this.emit("session_info_changed", { name: event.name, ctx });
    }));
    track(pi.on("agent_settled", (event, ctx) => this.handleAgentSettled(event.aborted, ctx)));
  }

  context(): ExtensionContext | undefined {
    return this.currentContext;
  }

  setContext(ctx: ExtensionContext): void {
    this.syncContext(ctx);
  }

  /** Identity of the currently tracked session; tokens become stale on shutdown or restart. */
  identity(): SessionIdentity {
    return { key: this.sessionKeyValue, generation: this.sessionGeneration };
  }

  isCurrent(identity: SessionIdentity | undefined): boolean {
    return identity !== undefined
      && this.active
      && identity.generation === this.sessionGeneration
      && identity.key === this.sessionKeyValue;
  }

  snapshot(): SessionSnapshot {
    const elapsedMs = this.elapsed + (this.runStarted === undefined ? 0 : Math.max(0, Date.now() - this.runStarted));
    const model = this.model;
    return {
      active: this.active,
      tracking: this.active,
      working: this.runStarted !== undefined,
      interactive: this.interactive,
      sessionId: this.sessionId,
      sessionName: this.sessionName,
      sessionFile: this.sessionFile,
      sessionDir: this.sessionDir,
      cwd: this.cwd,
      mode: this.mode,
      model,
      modelId: model?.id ?? "",
      provider: model?.provider ?? "",
      thinking: this.thinking,
      startedAt: this.startedAt,
      lastActivity: this.lastActivity,
      elapsedMs,
      turns: this.turns,
    };
  }

  on<K extends keyof SessionFactEvents>(type: K, listener: FactListener<K>): () => void {
    if (this.disposed) return () => {};
    const listeners = this.listeners[type];
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0).reverse()) off();
    for (const listeners of Object.values(this.listeners)) listeners.clear();
    this.active = false;
    this.interactive = false;
    this.currentContext = undefined;
  }

  private syncContext(ctx: ExtensionContext): void {
    if (this.active) {
      const key = sessionKey(ctx);
      if (key !== this.sessionKeyValue) {
        this.sessionKeyValue = key;
        this.sessionGeneration++;
      }
    }
    this.currentContext = ctx;
    this.cwd = ctx.cwd;
    this.mode = ctx.mode;
    this.interactive = this.active && (ctx.mode === "tui" || ctx.mode === "rpc");
    const manager = ctx.sessionManager as Partial<ExtensionContext["sessionManager"]>;
    if (typeof manager.getSessionId === "function") this.sessionId = manager.getSessionId();
    if (typeof manager.getSessionName === "function") this.sessionName = manager.getSessionName() ?? "";
    if (typeof manager.getSessionFile === "function") this.sessionFile = manager.getSessionFile();
    if (typeof manager.getSessionDir === "function") this.sessionDir = manager.getSessionDir();
  }

  private handleSessionStart(ctx: ExtensionContext): void | Promise<void> {
    this.active = true;
    this.failed = false;
    this.runStarted = undefined;
    this.startedAt = Date.now();
    this.lastActivity = 0;
    this.sessionGeneration++;
    this.sessionKeyValue = sessionKey(ctx);
    this.syncContext(ctx);
    this.model = ctx.model;
    this.thinking = ctx.thinkingLevel ?? this.pi.getThinkingLevel();
    ({ elapsed: this.elapsed, turns: this.turns } = sessionMetrics(ctx.sessionManager.getEntries()));
    return this.emit("session_start", { ctx });
  }

  private checkpointRun(): boolean {
    if (this.runStarted === undefined) return false;
    this.elapsed += Math.max(0, Date.now() - this.runStarted);
    this.runStarted = undefined;
    return true;
  }

  private handleSessionShutdown(ctx: ExtensionContext | undefined): void | Promise<void> {
    const finalized = this.checkpointRun();
    const eventContext = ctx ?? this.currentContext;
    this.active = false;
    this.interactive = false;
    this.currentContext = undefined;
    return this.emit("session_shutdown", { ctx: eventContext, finalized });
  }

  private handleModelSelect(model: SessionModel, ctx: ExtensionContext | undefined): void | Promise<void> {
    if (ctx !== undefined) this.syncContext(ctx);
    this.model = model;
    return this.emit("model_select", { model, ctx });
  }

  private handleThinkingSelect(level: string, ctx: ExtensionContext | undefined): void | Promise<void> {
    if (ctx !== undefined) this.syncContext(ctx);
    this.thinking = level;
    return this.emit("thinking_level_select", { level, ctx });
  }

  private handleAgentSettled(aborted: boolean, ctx: ExtensionContext): void | Promise<void> {
    this.syncContext(ctx);
    const checkpoint = this.checkpointRun();
    // A user abort is a stop, not a failure; only an error or failed compaction marks the run failed.
    const outcome = this.failed ? "failed" : "done";
    this.failed = false;
    return this.emit("agent_settled", { ctx, aborted, outcome, checkpoint });
  }

  private emit<K extends keyof SessionFactEvents>(type: K, event: SessionFactEvents[K]): void | Promise<void> {
    let pending: Promise<void>[] | undefined;
    for (const listener of [...this.listeners[type]]) {
      const result = listener(event);
      if (result instanceof Promise) (pending ??= []).push(result);
    }
    if (!pending) return;
    return Promise.all(pending).then(() => undefined);
  }
}

/** Ownership for runtime-lifetime capabilities such as subscriptions, patches, and async teardown. */
export class RuntimeScope {
  private readonly disposers: (() => void | Promise<void>)[] = [];
  private disposed = false;

  onDispose(disposer: () => void | Promise<void>): () => void {
    if (this.disposed) {
      void Promise.resolve().then(disposer).catch(() => {});
      return () => {};
    }
    this.disposers.push(disposer);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const index = this.disposers.indexOf(disposer);
      if (index >= 0) this.disposers.splice(index, 1);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.disposers.splice(0).reverse().map((disposer) => Promise.resolve().then(disposer));
    await Promise.allSettled(pending);
  }
}

/** Shared capabilities available to subsystems inside one extension runtime. */
export interface SessionRuntime {
  readonly pi: ExtensionAPI;
  readonly facts: SessionFacts;
  readonly scope: RuntimeScope;
}

export interface PluginRuntime extends SessionRuntime {
  readonly prompt: PromptPipeline;
}

/** Construct the session-scoped capabilities for one runtime without shared discovery. */
export function createSessionRuntime(pi: ExtensionAPI): SessionRuntime {
  const scope = new RuntimeScope();
  const facts = new SessionFacts(pi);
  scope.onDispose(() => facts.dispose());
  return { pi, facts, scope };
}

/**
 * The bundle composition root's runtime builder: one explicit owner for the shared session facts,
 * the prompt pipeline, and runtime-lifetime disposals. Each subsystem receives this object and
 * declares its own session-scoped resources explicitly.
 */
export function createRuntime(pi: ExtensionAPI): PluginRuntime {
  const session = createSessionRuntime(pi);
  const prompt = createPromptPipeline(pi);
  session.scope.onDispose(() => prompt.dispose());
  return { ...session, prompt };
}
