import { basename } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { presenceLockPath } from "../paths.ts";
import { createPresenceLock } from "../storage.ts";
import type { SessionFacts } from "../session-facts.ts";
import { isValidClientId } from "./config.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { buildVariables } from "./variables.ts";
import { listProcesses, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo } from "./processes.ts";
import { gitBranch } from "./runtime.ts";
import { transcriptTotals, type UsageTotals } from "./totals.ts";
import type { FlexActivity } from "./activity-service.ts";

export interface PresenceServiceDeps {
  facts: SessionFacts;
  activity: FlexActivity;
  reportError: (error: unknown) => void;
  syncWidget: (options?: { refresh?: boolean }) => Promise<void>;
}

/** Owns Discord presence, lock ownership, and this process's published presence record. */
export class PresenceService {
  private readonly lock = createPresenceLock(presenceLockPath);
  private presence?: DiscordPresence;
  private presenceEpoch = 0;
  private reportedPresenceError = "";
  private self?: ProcessInfo;
  private presenceState: PresenceState = "off";
  private presenceError = "";
  private updateTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private pendingTotals?: UsageTotals;

  constructor(private readonly deps: PresenceServiceDeps) {}

  selfInfo(): ProcessInfo | undefined {
    return this.self;
  }

  activeProcesses(): ProcessInfo[] {
    return listProcesses(Date.now(), this.self);
  }

  clientState(): PresenceState | undefined {
    return this.presence?.state;
  }

  publicState(): PresenceState {
    return this.presence?.state ?? "off";
  }

  clientError(): string | undefined {
    return this.presence?.error;
  }

  publishSelfProcess(totals?: UsageTotals): void {
    const ctx = this.deps.facts.context();
    const snapshot = this.deps.facts.snapshot();
    if (!snapshot.interactive || this.deps.activity.isStopped() || !ctx) return;
    const sessionTotals = totals ?? this.pendingTotals ?? transcriptTotals(ctx.sessionManager.getEntries());
    this.self = {
      pid: process.pid,
      sessionId: snapshot.sessionId,
      sessionName: snapshot.sessionName,
      model: snapshot.model?.id ?? "",
      provider: snapshot.model?.provider ?? "",
      project: basename(snapshot.cwd),
      cwd: snapshot.cwd,
      branch: gitBranch(snapshot.cwd),
      thinking: snapshot.thinking,
      contextPercent: ctx.getContextUsage()?.percent ?? null,
      sessionTokens: sessionTotals.total,
      sessionCost: sessionTotals.cost,
      streaming: snapshot.working,
      lastActivity: snapshot.lastActivity,
      startedAt: snapshot.startedAt,
      updatedAt: Date.now(),
      presence: this.presenceState,
      presenceError: this.presenceError,
    };
    try { publish(this.self); } catch (error) { this.deps.reportError(error); }
  }

  private setProcessPresence(state: PresenceState, error: string): void {
    if (state === this.presenceState && error === this.presenceError) return;
    this.presenceState = state;
    this.presenceError = error;
    this.publishSelfProcess();
  }

  private getPresence(): DiscordPresence {
    const existing = this.presence;
    if (existing) return existing;
    const created = new DiscordPresence(() => {
      const presence = this.presence;
      this.setProcessPresence(presence?.state ?? "off", presence?.error ?? "");
      // The status callback only warns on a new error; reconnect attempts stay quiet.
      if (presence?.state === "connected") {
        this.reportedPresenceError = "";
        return;
      }
      const error = presence?.state === "error" ? presence.error : undefined;
      if (!error || error === this.reportedPresenceError) return;
      this.reportedPresenceError = error;
      this.deps.facts.context()?.ui.notify(`discord presence: ${error}`, "warning");
    });
    this.presence = created;
    return created;
  }

  private async pushActivity(ctx: ExtensionContext, processes: number, epoch: number): Promise<void> {
    try {
      // Session fields are live; all-time/day totals can lag two minutes without anyone noticing,
      // and that turns the only expensive part (walking the session tree) into a rare scan.
      const totals = transcriptTotals(ctx.sessionManager.getEntries());
      const vars = buildVariables(await this.deps.activity.variableContext(ctx, processes, 120_000, undefined, true, totals));
      const profile = this.deps.activity.config().presence;
      if (this.deps.activity.isStopped() || epoch !== this.presenceEpoch || this.deps.facts.context() !== ctx
        || !profile.enabled || !isValidClientId(profile.clientId)) return;
      this.pendingTotals = totals;
      try {
        const client = this.getPresence();
        if (client.clientId !== profile.clientId || client.state === "off") client.start(profile.clientId);
        client.setActivity(buildActivity(profile, vars, this.deps.facts.snapshot().startedAt));
        this.publishSelfProcess(totals);
      } finally {
        this.pendingTotals = undefined;
      }
    } catch (error) {
      this.deps.reportError(error);
    }
  }

  async syncPresence(push: boolean): Promise<void> {
    const ctx = this.deps.facts.context();
    const snapshot = this.deps.facts.snapshot();
    if (this.deps.activity.isStopped() || !snapshot.interactive || !ctx) return;
    const config = this.deps.activity.config();
    if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) {
      this.stopPresence();
      return;
    }
    const processes = this.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    if (chosen?.pid !== process.pid) {
      this.stopPresence();
      return;
    }
    if (!this.lock.claim()) {
      // Another process owns presence; a previous owner must stop pushing.
      this.stopPresence();
      return;
    }
    if (!this.presence || this.presence.state === "off" || push) {
      const epoch = ++this.presenceEpoch;
      await this.pushActivity(ctx, processes.length, epoch);
    }
  }

  stopPresence(): void {
    this.presenceEpoch++;
    this.presence?.stop();
    this.setProcessPresence("off", "");
    this.lock.release();
  }

  scheduleUpdate(delay = 600): void {
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      void this.syncPresence(true).catch(this.deps.reportError);
      void this.deps.syncWidget().catch(this.deps.reportError);
    }, delay);
    this.updateTimer.unref();
  }

  startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => { this.publishSelfProcess(); }, 15_000);
    this.heartbeatTimer.unref();
  }

  clearTimers(): void {
    clearTimeout(this.updateTimer);
    clearInterval(this.heartbeatTimer);
    this.updateTimer = undefined;
    this.heartbeatTimer = undefined;
  }

  resetSession(): void {
    this.clearTimers();
    this.stopPresence();
    this.self = undefined;
    this.presence = undefined;
    this.presenceState = "off";
    this.presenceError = "";
    this.reportedPresenceError = "";
  }

  shutdown(): void {
    this.clearTimers();
    this.stopPresence();
    removeProcess();
    this.self = undefined;
    this.presence = undefined;
  }
}
