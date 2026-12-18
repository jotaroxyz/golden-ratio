import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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

function isInteractive(mode: SessionMode): boolean {
  return mode === "tui" || mode === "rpc";
}

/** Shared session state and event fan-out, installed once per ExtensionAPI. */
export class SessionFacts {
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
  private runStarted?: number;
  private elapsed = 0;
  private turns = 0;
  private failed = false;
  private currentContext?: ExtensionContext;
  private sessionId = "";
  private sessionName = "";
  private sessionFile?: string;
  private sessionDir = "";
  private cwd = "";
  private mode: SessionMode = "tui";
  private interactive = false;
  private model?: SessionModel;
  private thinking = "";
  private startedAt = 0;
  private lastActivity = 0;

  constructor(private readonly pi: ExtensionAPI) {
    pi.on("session_start", (_event, ctx) => this.handleSessionStart(ctx));
    pi.on("session_shutdown", (_event, ctx) => this.handleSessionShutdown(ctx));
    pi.on("input", (event) => {
      if (this.active && event.source !== "extension") this.lastActivity = Date.now();
      void this.emit("input", { source: event.source });
    });
    pi.on("before_agent_start", (event, ctx) => {
      this.syncContext(ctx);
      void this.emit("before_agent_start", { messageType: event.messageType, ctx });
    });
    pi.on("agent_start", (_event, ctx) => {
      this.syncContext(ctx);
      if (this.active && this.runStarted === undefined) {
        this.runStarted = Date.now();
        this.failed = false;
      }
      return this.emit("agent_start", { ctx });
    });
    pi.on("turn_start", (_event, ctx) => {
      this.syncContext(ctx);
      if (!this.active) return;
      this.turns++;
      return this.emit("turn_start", { ctx });
    });
    pi.on("turn_end", (_event, ctx) => {
      this.syncContext(ctx);
      void this.emit("turn_end", { ctx });
    });
    pi.on("message_end", (event) => {
      if (event.message.role !== "assistant") return;
      this.failed = event.message.stopReason === "error";
      void this.emit("message_end", { role: event.message.role, stopReason: event.message.stopReason });
    });
    pi.on("session_compact_failed", (event) => {
      if (!event.willRetry && !event.aborted) this.failed = true;
      return this.emit("session_compact_failed", { willRetry: event.willRetry, aborted: event.aborted });
    });
    pi.on("model_select", (event, ctx?: ExtensionContext) => this.handleModelSelect(event.model, ctx));
    pi.on("thinking_level_select", (event, ctx?: ExtensionContext) => this.handleThinkingSelect(event.level, ctx));
    pi.on("session_info_changed", (event, ctx?: ExtensionContext) => {
      if (ctx !== undefined) this.syncContext(ctx);
      if (event.name !== undefined) this.sessionName = event.name;
      return this.emit("session_info_changed", { name: event.name, ctx });
    });
    pi.on("agent_settled", (event, ctx) => this.handleAgentSettled(event.aborted, ctx));
  }

  context(): ExtensionContext | undefined {
    return this.currentContext;
  }

  setContext(ctx: ExtensionContext): void {
    this.syncContext(ctx);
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
    const listeners = this.listeners[type];
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  private syncContext(ctx: ExtensionContext): void {
    this.currentContext = ctx;
    this.cwd = ctx.cwd;
    this.mode = ctx.mode;
    this.interactive = this.active && isInteractive(ctx.mode);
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
    this.syncContext(ctx);
    this.model = ctx.model;
    this.thinking = ctx.thinkingLevel ?? this.pi.getThinkingLevel();
    ({ elapsed: this.elapsed, turns: this.turns } = sessionMetrics(ctx.sessionManager.getEntries()));
    return this.emit("session_start", { ctx });
  }

  private handleSessionShutdown(ctx: ExtensionContext | undefined): void | Promise<void> {
    let finalized = false;
    if (this.runStarted !== undefined) {
      this.elapsed += Math.max(0, Date.now() - this.runStarted);
      this.runStarted = undefined;
      finalized = true;
    }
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
    let checkpoint = false;
    if (this.runStarted !== undefined) {
      this.elapsed += Math.max(0, Date.now() - this.runStarted);
      this.runStarted = undefined;
      checkpoint = true;
    }
    const outcome = this.failed || aborted ? "failed" : "done";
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

const shared = new WeakMap<ExtensionAPI, SessionFacts>();

export function getSessionFacts(pi: ExtensionAPI): SessionFacts {
  let facts = shared.get(pi);
  if (!facts) {
    facts = new SessionFacts(pi);
    shared.set(pi, facts);
  }
  return facts;
}
