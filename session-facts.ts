import type { ExtensionAPI, ExtensionContext, SessionTreeEvent } from "@earendil-works/pi-coding-agent";
import { createPromptPipeline, type PromptPipeline } from "./prompt.ts";
import { sessionMetrics } from "./session.ts";

type SessionMode = ExtensionContext["mode"];
type SessionModel = ExtensionContext["model"];
type FactListener<K extends keyof SessionFactEvents> = (event: SessionFactEvents[K]) => void | Promise<void>;
type StoredListener = (event: never) => void | Promise<void>;


export interface SessionBranchResetEvent {
  ctx: ExtensionContext;
  newLeafId: string | null;
  oldLeafId: string | null;
  summaryEntry?: SessionTreeEvent["summaryEntry"];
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
  branch_reset: SessionBranchResetEvent;
  session_tree: SessionBranchResetEvent;
}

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

/** Derive a stable session key from the session manager/id; managerless contexts share one lifecycle key, never wrapper identity. */
export function sessionKey(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager as Partial<ExtensionContext["sessionManager"]> | undefined;
  if (!manager || typeof manager !== "object") return "context";
  const id = typeof manager.getSessionId === "function" ? manager.getSessionId() : undefined;
  if (typeof id === "string" && id) return `id:${id}`;
  const token = managerTokens.get(manager) ?? nextManagerToken++;
  managerTokens.set(manager, token);
  return `manager:${token}`;
}

type SessionManagerEntrySource = {
  getEntries?: () => readonly unknown[];
  getHeader?: () => unknown;
};

/** One live metrics scope: all session entries (all branches) with the fork header attached for copied-history exclusion. */
function liveMetricEntries(ctx: ExtensionContext): readonly unknown[] {
  const manager = ctx.sessionManager as SessionManagerEntrySource | undefined;
  if (!manager || typeof manager.getEntries !== "function") return [];
  const entries = manager.getEntries();
  const header = typeof manager.getHeader === "function" ? manager.getHeader() : undefined;
  return header ? [header, ...entries] : entries;
}

function listenerError(failures: unknown[]): AggregateError {
  const messages = failures.map((error) => error instanceof Error ? error.message : String(error));
  return new AggregateError(failures, `session listener failed: ${messages.join("; ")}`);
}

/** Shared session state and event fan-out, installed once per runtime by the composition root. */
export class SessionFacts implements SessionGuard {
  private readonly listeners: Partial<Record<string, Set<StoredListener>>> = {};
  private readonly offs: (() => void)[] = [];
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
  private model?: SessionModel;
  private thinking = "";
  private startedAt = 0;
  private lastActivity = 0;

  constructor(private readonly pi: ExtensionAPI) {
    const subscriptions = [
      pi.on("session_start", (_event, ctx) => {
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
        const metrics = sessionMetrics(liveMetricEntries(ctx));
        this.elapsed = metrics.elapsed;
        this.turns = metrics.turns;
        return this.emit("session_start", { ctx });
      }),
      pi.on("session_shutdown", (_event, ctx) => {
        const finalized = this.checkpointRun();
        const eventContext = (ctx as ExtensionContext | undefined) ?? this.currentContext;
        this.active = false;
        this.currentContext = undefined;
        return this.emit("session_shutdown", { ctx: eventContext, finalized });
      }),
      pi.on("input", (event) => {
        if (this.active && event.source !== "extension") this.lastActivity = Date.now();
        return this.emit("input", { source: event.source });
      }),
      pi.on("before_agent_start", (event, ctx) =>
        this.syncContext(ctx).emit("before_agent_start", { messageType: event.messageType, ctx })),
      pi.on("agent_start", (_event, ctx) => {
        this.syncContext(ctx);
        if (this.active && this.runStarted === undefined) {
          this.runStarted = Date.now();
          this.failed = false;
        }
        return this.emit("agent_start", { ctx });
      }),
      pi.on("turn_start", (_event, ctx) => {
        if (!this.syncContext(ctx).active) return;
        this.turns++;
        return this.emit("turn_start", { ctx });
      }),
      pi.on("turn_end", (_event, ctx) => this.syncContext(ctx).emit("turn_end", { ctx })),
      pi.on("message_end", (event) => {
        if (event.message.role !== "assistant") return;
        this.failed = event.message.stopReason === "error";
        return this.emit("message_end", { role: event.message.role, stopReason: event.message.stopReason });
      }),
      pi.on("session_compact_failed", (event) => {
        if (!event.willRetry && !event.aborted) this.failed = true;
        return this.emit("session_compact_failed", { willRetry: event.willRetry, aborted: event.aborted });
      }),
      pi.on("model_select", (event, ctx?: ExtensionContext) => {
        if (ctx !== undefined) this.syncContext(ctx);
        this.model = event.model;
        return this.emit("model_select", { model: event.model, ctx });
      }),
      pi.on("thinking_level_select", (event, ctx?: ExtensionContext) => {
        if (ctx !== undefined) this.syncContext(ctx);
        this.thinking = event.level;
        return this.emit("thinking_level_select", { level: event.level, ctx });
      }),
      pi.on("session_info_changed", (event, ctx?: ExtensionContext) => {
        if (ctx !== undefined) this.syncContext(ctx);
        this.sessionName = event.name ?? (ctx === undefined ? this.sessionName : "");
        return this.emit("session_info_changed", { name: event.name, ctx });
      }),
      pi.on("agent_settled", (event, ctx) => {
        this.syncContext(ctx);
        const checkpoint = this.checkpointRun();
        // A user abort is a stop, not a failure; only an error or failed compaction marks the run failed.
        const outcome = this.failed ? "failed" : "done";
        this.failed = false;
        return this.emit("agent_settled", { ctx, aborted: event.aborted, outcome, checkpoint });
      }),
      pi.on("session_tree", (event, ctx) => {
        const generation = this.sessionGeneration;
        this.syncContext(ctx);
        if (this.sessionGeneration === generation) this.sessionGeneration++;
        this.failed = false;
        this.model = ctx.model ?? this.model;
        this.thinking = ctx.thinkingLevel ?? this.pi.getThinkingLevel();
        const metrics = sessionMetrics(liveMetricEntries(ctx));
        this.elapsed = metrics.elapsed;
        this.turns = metrics.turns;
        return this.emitBranch({
          ctx,
          newLeafId: event.newLeafId,
          oldLeafId: event.oldLeafId,
          ...(event.summaryEntry === undefined ? {} : { summaryEntry: event.summaryEntry }),
        });
      }),
    ];
    this.offs.push(...subscriptions.filter((off): off is () => void => typeof off === "function"));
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
    return identity !== undefined && this.active
      && identity.generation === this.sessionGeneration && identity.key === this.sessionKeyValue;
  }

  snapshot() {
    return {
      active: this.active,
      tracking: this.active,
      working: this.runStarted !== undefined,
      interactive: this.active && (this.mode === "tui" || this.mode === "rpc"),
      sessionId: this.sessionId,
      sessionName: this.sessionName,
      sessionFile: this.sessionFile,
      sessionDir: this.sessionDir,
      cwd: this.cwd,
      mode: this.mode,
      model: this.model,
      modelId: this.model?.id ?? "",
      provider: this.model?.provider ?? "",
      thinking: this.thinking,
      startedAt: this.startedAt,
      lastActivity: this.lastActivity,
      elapsedMs: this.elapsed + (this.runStarted === undefined ? 0 : Math.max(0, Date.now() - this.runStarted)),
      turns: this.turns,
    };
  }

  on<K extends keyof SessionFactEvents>(type: K, listener: FactListener<K>): () => void {
    if (this.disposed) return () => {};
    const listeners = (this.listeners[type] ??= new Set<StoredListener>());
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0).reverse()) off();
    for (const listeners of Object.values(this.listeners)) listeners?.clear();
    this.active = false;
    this.currentContext = undefined;
  }

  private syncContext(ctx: ExtensionContext): this {
    if (ctx === this.currentContext && this.active) return this;
    const key = this.active ? sessionKey(ctx) : this.sessionKeyValue;
    if (key !== this.sessionKeyValue) this.sessionGeneration++;
    this.sessionKeyValue = key;
    const manager = ctx.sessionManager as Partial<ExtensionContext["sessionManager"]> | undefined;
    this.currentContext = ctx;
    this.cwd = ctx.cwd;
    this.mode = ctx.mode;
    this.sessionId = manager && typeof manager.getSessionId === "function" ? manager.getSessionId() : "";
    this.sessionName = manager && typeof manager.getSessionName === "function" ? manager.getSessionName() ?? "" : "";
    this.sessionFile = manager && typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
    this.sessionDir = manager && typeof manager.getSessionDir === "function" ? manager.getSessionDir() : "";
    return this;
  }

  private checkpointRun(): boolean {
    if (this.runStarted === undefined) return false;
    this.elapsed += Math.max(0, Date.now() - this.runStarted);
    this.runStarted = undefined;
    return true;
  }

  private emitBranch(event: SessionBranchResetEvent): void | Promise<void> {
    if (!this.listeners.branch_reset?.size && !this.listeners.session_tree?.size) return;
    const failures: unknown[] = [];
    const pending: Promise<void>[] = [];
    for (const type of ["branch_reset", "session_tree"] as const) this.dispatch(type, event, failures, pending);
    return this.settleEmit(failures, pending);
  }

  private emit<K extends keyof SessionFactEvents>(type: K, event: SessionFactEvents[K]): void | Promise<void> {
    if (!this.listeners[type]?.size) return;
    const failures: unknown[] = [];
    const pending: Promise<void>[] = [];
    this.dispatch(type, event, failures, pending);
    return this.settleEmit(failures, pending);
  }

  private dispatch(type: keyof SessionFactEvents, event: unknown, failures: unknown[], pending: Promise<void>[]): void {
    const listeners = this.listeners[type];
    if (!listeners?.size) return;
    for (const listener of [...listeners]) {
      try {
        const result = (listener as (value: unknown) => void | Promise<void>)(event);
        if (result instanceof Promise) {
          pending.push(result.catch((error: unknown) => {
            failures.push(error);
          }));
        }
      } catch (error) {
        failures.push(error);
      }
    }
  }

  private settleEmit(failures: unknown[], pending: Promise<void>[]): void | Promise<void> {
    if (pending.length === 0) {
      if (failures.length > 0) throw listenerError(failures);
      return undefined;
    }
    return Promise.all(pending).then(() => {
      if (failures.length > 0) throw listenerError(failures);
    });
  }
}

export type SessionSnapshot = ReturnType<SessionFacts["snapshot"]>;

/** Ownership for runtime-lifetime capabilities such as subscriptions, patches, and async teardown. */
export class RuntimeScope {
  private readonly disposers = new Map<symbol, () => void | Promise<void>>();
  private disposed = false;
  private disposing?: Promise<void>;

  onDispose(disposer: () => void | Promise<void>): () => void {
    if (this.disposed) {
      void Promise.resolve().then(disposer).catch(() => {});
      return () => {};
    }
    const token = Symbol();
    this.disposers.set(token, disposer);
    return () => void this.disposers.delete(token);
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    const pending = [...this.disposers.values()].reverse();
    this.disposers.clear();
    this.disposing = (async () => {
      for (const disposer of pending) {
        try {
          await disposer();
        } catch {}
      }
    })();
    return this.disposing;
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

const runtimeSealers = new WeakMap<RuntimeScope, () => void>();

/**
 * Register teardown after domain handlers. `sealRuntime` gives the composition root a handler after every subsystem
 * factory; standalone runtimes also register one on first session_start. Every shutdown disposes the scope regardless
 * of payload shape.
 */
function wireRuntimeTeardown(pi: ExtensionAPI, scope: RuntimeScope): void {
  const offs: (() => void)[] = [];
  const track = (off: unknown): void => { if (typeof off === "function") offs.push(off as () => void); };
  let registered = false;
  const register = (): void => {
    if (registered) return;
    registered = true;
    track(pi.on("session_shutdown", () => scope.dispose()));
  };
  track(pi.on("session_start", register));
  track(pi.on("session_shutdown", () => {
    if (registered) return;
    return scope.dispose();
  }));
  scope.onDispose(() => {
    for (const off of offs.splice(0).reverse()) off();
  });
  runtimeSealers.set(scope, register);
}

/** Place the runtime teardown after all domain session_shutdown handlers registered by subsystem factories. */
export function sealRuntime(runtime: SessionRuntime): void {
  runtimeSealers.get(runtime.scope)?.();
}

/** Construct the session-scoped capabilities for one runtime without shared discovery. */
export function createSessionRuntime(pi: ExtensionAPI): SessionRuntime {
  const scope = new RuntimeScope();
  const facts = new SessionFacts(pi);
  scope.onDispose(() => facts.dispose());
  wireRuntimeTeardown(pi, scope);
  return { pi, facts, scope };
}

/**
 * Bundle composition root runtime builder: one explicit owner for shared session facts, the prompt pipeline, and
 * runtime-lifetime disposals; each subsystem receives this object and declares its own session-scoped resources.
 */
export function createRuntime(pi: ExtensionAPI): PluginRuntime {
  const session = createSessionRuntime(pi);
  const prompt = createPromptPipeline(pi);
  session.scope.onDispose(() => prompt.dispose());
  session.scope.onDispose(session.facts.on("branch_reset", () => prompt.reset()));
  return { ...session, prompt };
}
