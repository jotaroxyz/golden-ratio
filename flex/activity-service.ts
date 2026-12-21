import { existsSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clockTime } from "../format.ts";
import { configPath, hostSessionsDir, subagentSessionsDir, usageCachePath } from "../paths.ts";
import type { SessionFacts } from "../session-facts.ts";
import { isRecord } from "../util.ts";
import { buildPanelState, type PanelState } from "./panel-state.ts";
import type { PresenceService } from "./presence-service.ts";
import {
  loadConfigSnapshot, sanitizeConfig, saveConfig, withGeneratedWidgetKey, isValidClientId, type FlexConfig,
} from "./config.ts";
import {
  createPresenceLock, listProcesses, presenceLockPath, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo,
} from "./processes.ts";
import { buildActivity } from "./presence.ts";
import { gitBranch } from "./runtime.ts";
import { transcriptTotals, type UsageTotals } from "../session.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, type VariableContext } from "./variables.ts";
import { buildWidgetPayload, widgetLocalUrl } from "./widget.ts";
import type { WidgetService } from "./widget-service.ts";

const contains = (directory: string, path: string): boolean => {
  const part = relative(directory, path);
  return part === "" || (!part.startsWith("..") && !isAbsolute(part));
};

export interface FlexCoordinatorDeps {
  facts: SessionFacts;
  presence: PresenceService;
  widget: WidgetService;
  reportError: (error: unknown) => void;
  clearError: () => void;
  onSessionEnd?: () => void;
}

export interface FlexSelection {
  processes: ProcessInfo[];
  chosen?: ProcessInfo;
  local: boolean;
}

/**
 * The single Flex coordinator. It owns configuration reconciliation, usage/variable snapshots,
 * process selection and publication, timer scheduling, and session lifecycle. Discord and the
 * widget endpoint are independent consumers of the snapshots it pushes; control flow is one-way.
 */
export class FlexCoordinator {
  readonly store: UsageStore;
  private readonly lock = createPresenceLock(presenceLockPath);
  private configValue: FlexConfig = sanitizeConfig(undefined);
  private configStamp: string | undefined;
  private stopped = false;
  private self?: ProcessInfo;
  private presenceState: PresenceState = "off";
  private presenceError = "";
  private pendingTotals?: UsageTotals;
  private totalsCache?: { manager: unknown; key: string; count: number; totals: UsageTotals };
  private presenceEpoch = 0;
  private refreshTimer?: NodeJS.Timeout;
  private selectionTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private updateTimer?: NodeJS.Timeout;
  private readonly offs: (() => void)[] = [];

  constructor(private readonly deps: FlexCoordinatorDeps) {
    this.store = createUsageStore({
      dirs: () => this.scannedDirs(),
      cachePath: usageCachePath(),
    });
    const { facts } = deps;
    const onMetaChange = (): void => {
      if (!facts.snapshot().interactive) return;
      this.publishSelfProcess();
      this.scheduleUpdate(300);
    };
    this.offs.push(
      facts.on("session_start", () => { this.beginSession(); }),
      facts.on("input", ({ source }) => {
        if (!facts.snapshot().interactive || source === "extension") return;
        this.publishSelfProcess();
      }),
      facts.on("before_agent_start", ({ messageType }) => {
        if (messageType !== "user" || !facts.snapshot().interactive) return;
        this.publishSelfProcess();
        this.scheduleUpdate(400);
      }),
      facts.on("agent_settled", () => {
        if (!facts.snapshot().interactive) return;
        this.publishSelfProcess();
        this.scheduleUpdate(500);
      }),
      facts.on("model_select", onMetaChange),
      facts.on("thinking_level_select", onMetaChange),
      facts.on("session_info_changed", onMetaChange),
      facts.on("session_shutdown", () => { this.endSession(); }),
    );
  }

  config(): FlexConfig {
    return this.configValue;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  startedAt(): number {
    return this.deps.facts.snapshot().startedAt;
  }

  scannedDirs(): string[] {
    // The active session may live outside the default tree (--session-dir); include it without re-walking the default tree.
    const current = this.deps.facts.context()?.sessionManager.getSessionDir();
    const sessions = hostSessionsDir();
    const subagents = subagentSessionsDir();
    const outside = current && !contains(sessions, current) && !contains(subagents, current);
    return [
      sessions,
      ...(existsSync(subagents) ? [subagents] : []),
      ...(outside ? [current] : []),
      ...this.configValue.usage.extraSessionDirs,
    ];
  }

  async variableContext(
    ctx: ExtensionContext,
    processes = this.activeProcesses().length,
    statsAgeMs = 5000,
    stats?: UsageStats,
    light = false,
    sessionTotals?: UsageTotals,
  ): Promise<VariableContext> {
    const contextUsage = ctx.getContextUsage();
    const info = this.self;
    const snapshot = this.deps.facts.snapshot();
    const totals = sessionTotals ?? this.sessionTotals(ctx);
    return {
      stats: stats ?? (light ? await this.store.getSummary(statsAgeMs) : await this.store.get(statsAgeMs)),
      model: info?.model || snapshot.model?.id,
      provider: info?.provider || snapshot.provider,
      project: info?.project || basename(snapshot.cwd),
      cwd: info?.cwd || snapshot.cwd,
      sessionName: info?.sessionName ?? snapshot.sessionName,
      sessionId: info?.sessionId ?? snapshot.sessionId,
      session: totals,
      context: contextUsage
        ? { tokens: contextUsage.tokens, percent: contextUsage.percent, window: contextUsage.contextWindow }
        : undefined,
      thinking: info?.thinking || snapshot.thinking,
      gitBranch: info?.branch ?? gitBranch(snapshot.cwd),
      processes,
      startedAt: snapshot.startedAt,
    };
  }

  private sessionTotals(ctx: ExtensionContext): UsageTotals {
    const manager = ctx.sessionManager as ExtensionContext["sessionManager"] & { getEntryCount?: () => number };
    const identity = this.deps.facts.identity();
    const key = `${identity.key}:${identity.generation}`;
    const count = typeof manager.getEntryCount === "function" ? manager.getEntryCount() : undefined;
    const cached = this.totalsCache;
    if (count !== undefined && cached && cached.manager === manager && cached.key === key && cached.count === count) {
      return cached.totals;
    }
    const totals = transcriptTotals(manager.getEntries());
    if (count !== undefined) this.totalsCache = { manager, key, count, totals };
    return totals;
  }

  activeProcesses(): ProcessInfo[] {
    return listProcesses(Date.now(), this.self);
  }

  selection(): FlexSelection {
    const config = this.configValue;
    const processes = this.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    return { processes, chosen, local: !chosen || chosen.pid === process.pid };
  }

  presencePublicState(): PresenceState {
    return this.presenceState;
  }

  presenceClientState(): PresenceState | undefined {
    return this.deps.presence.clientState();
  }

  widgetStatusText(): string {
    const widget = this.configValue.widget;
    if (!widget.enabled) return "widget off";
    const status = this.deps.widget.status();
    if (!status.running) return `widget error (${status.error || "starting"})`;
    return `widget on · ${widgetLocalUrl(widget.port, widget.key)}${status.snapshotAt ? ` · snapshot ${clockTime(new Date(status.snapshotAt))}` : ""}`;
  }

  presenceChanged(state: PresenceState, error: string): void {
    if (state === this.presenceState && error === this.presenceError) return;
    this.presenceState = state;
    this.presenceError = error;
    this.publishSelfProcess();
  }

  clearTimers(): void {
    clearInterval(this.refreshTimer);
    clearInterval(this.selectionTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.updateTimer);
    this.refreshTimer = undefined;
    this.selectionTimer = undefined;
    this.heartbeatTimer = undefined;
    this.updateTimer = undefined;
  }

  private every(ms: number, tick: () => Promise<void>): NodeJS.Timeout {
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        try {
          await tick();
        } catch (error) {
          this.deps.reportError(error);
        } finally {
          busy = false;
        }
      })();
    }, ms);
    timer.unref();
    return timer;
  }

  intervalMs(): number {
    return Math.max(15, this.configValue.presence.updateIntervalSec) * 1000;
  }

  private startRefreshTimer(): void {
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    if (this.stopped) return;
    this.refreshTimer = this.every(this.intervalMs(), async () => {
      this.reloadConfig();
      await this.syncPresence(true);
      await this.syncWidget();
    });
  }

  reloadConfig(): void {
    if (this.stopped) return;
    let snapshot: { config: FlexConfig; stamp: string };
    try {
      snapshot = loadConfigSnapshot();
    } catch (error) {
      this.deps.reportError(error);
      return;
    }
    if (snapshot.stamp === this.configStamp) return;
    const intervalChanged = snapshot.config.presence.updateIntervalSec !== this.configValue.presence.updateIntervalSec;
    this.configValue = snapshot.config;
    this.configStamp = snapshot.stamp;
    this.deps.clearError();
    if (intervalChanged && this.deps.facts.snapshot().interactive) this.startRefreshTimer();
  }

  private startTimers(): void {
    this.startRefreshTimer();
    clearInterval(this.selectionTimer);
    // Ownership is checked faster than the card refreshes so a window switch hands over quickly.
    this.selectionTimer = this.every(5000, async () => {
      this.reloadConfig();
      await this.syncPresence(false);
      // Ownership is rechecked here; the snapshot itself only rebuilds on presence refresh.
      await this.syncWidget({ refresh: false });
    });
  }

  private startHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => { this.publishSelfProcess(); }, 15_000);
    this.heartbeatTimer.unref();
  }

  scheduleUpdate(delay = 600): void {
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      void this.syncPresence(true).catch(this.deps.reportError);
      void this.syncWidget().catch(this.deps.reportError);
    }, delay);
    this.updateTimer.unref();
  }

  private beginSession(): void {
    this.clearTimers();
    this.presenceEpoch++;
    this.deps.presence.reset();
    this.lock.release();
    this.presenceState = "off";
    this.presenceError = "";
    this.self = undefined;
    this.totalsCache = undefined;
    this.deps.widget.resetSession();
    this.stopped = false;
    this.reloadConfig();
    if (!this.deps.facts.snapshot().interactive) return;
    this.publishSelfProcess();
    this.startHeartbeat();
    this.startTimers();
    void this.syncWidget().catch(this.deps.reportError);
    const config = this.configValue;
    if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) return;
    void this.syncPresence(true).catch(this.deps.reportError);
  }

  private endSession(): void {
    this.stopped = true;
    this.clearTimers();
    this.presenceEpoch++;
    this.deps.presence.shutdown();
    this.lock.release();
    this.presenceState = "off";
    this.presenceError = "";
    removeProcess();
    this.self = undefined;
    this.totalsCache = undefined;
    this.deps.widget.shutdown();
    this.deps.onSessionEnd?.();
  }

  dispose(): void {
    for (const off of this.offs.splice(0).reverse()) off();
    this.endSession();
  }

  publishSelfProcess(totals?: UsageTotals): void {
    try {
      const ctx = this.deps.facts.context();
      const snapshot = this.deps.facts.snapshot();
      if (!snapshot.interactive || this.stopped || !ctx) return;
      const sessionTotals = totals ?? this.pendingTotals ?? this.sessionTotals(ctx);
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
      publish(this.self);
    } catch (error) {
      this.deps.reportError(error);
    }
  }

  private stopPresence(): void {
    this.presenceEpoch++;
    this.deps.presence.stop();
    this.presenceState = "off";
    this.presenceError = "";
    this.lock.release();
  }

  private async pushActivity(
    ctx: ExtensionContext,
    processes: number,
    epoch: number,
    session: ReturnType<SessionFacts["identity"]>,
  ): Promise<void> {
    try {
      // Session fields are live; all-time/day totals can lag two minutes without anyone noticing,
      // and that turns the only expensive part (walking the session tree) into a rare scan.
      const totals = this.sessionTotals(ctx);
      const vars = buildVariables(await this.variableContext(ctx, processes, 120_000, undefined, true, totals));
      const profile = this.configValue.presence;
      if (this.stopped || epoch !== this.presenceEpoch || !this.deps.facts.isCurrent(session)
        || !profile.enabled || !isValidClientId(profile.clientId)) return;
      this.pendingTotals = totals;
      try {
        this.deps.presence.apply({
          clientId: profile.clientId,
          activity: buildActivity(profile, vars, this.deps.facts.snapshot().startedAt),
        });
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
    if (this.stopped || !snapshot.interactive || !ctx) return;
    const config = this.configValue;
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
    if (!this.deps.presence.hasClient() || this.deps.presence.state() === "off" || push) {
      const epoch = ++this.presenceEpoch;
      await this.pushActivity(ctx, processes.length, epoch, this.deps.facts.identity());
    }
  }

  async syncWidget(options: { refresh?: boolean } = {}): Promise<void> {
    const ctx = this.deps.facts.context();
    const snapshot = this.deps.facts.snapshot();
    const session = this.deps.facts.identity();
    if (this.stopped || !snapshot.interactive || !ctx) return;
    const config = this.configValue;
    if (!config.widget.enabled) {
      this.deps.widget.stop();
      return;
    }
    if (!config.widget.key) {
      await this.applyConfig(withGeneratedWidgetKey(config));
      return;
    }
    const processes = this.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    if (chosen && chosen.pid !== process.pid) {
      this.deps.widget.stop();
      return;
    }
    const result = await this.deps.widget.ensure(config.widget.port, config.widget.key);
    if (!result.ready) return;
    if (options.refresh === false && !result.started) return;
    const fresh = await this.variableContext(ctx, processes.length, 120_000, undefined, true);
    const latest = this.configValue.widget;
    if (this.isStopped() || !this.deps.facts.isCurrent(session) || !latest.enabled
      || latest.port !== config.widget.port || latest.key !== config.widget.key) return;
    this.deps.widget.setSnapshot(buildWidgetPayload(fresh));
  }

  async applyConfig(next: FlexConfig): Promise<void> {
    const normalized = next.widget.enabled && !next.widget.key ? withGeneratedWidgetKey(next) : next;
    await saveConfig(normalized);
    // Pair the snapshot with its own stamp; another writer between the two cannot stale-cache us.
    const loaded = loadConfigSnapshot();
    this.configValue = loaded.config;
    this.configStamp = loaded.stamp;
    this.deps.clearError();
    if (!this.stopped && this.deps.facts.snapshot().interactive) this.startRefreshTimer();
    this.publishSelfProcess();
    if (this.stopped || !this.deps.facts.snapshot().interactive) return;
    await this.syncPresence(true);
    await this.syncWidget().catch(this.deps.reportError);
  }

  adoptContext(ctx: ExtensionContext): void {
    this.deps.facts.setContext(ctx);
    this.reloadConfig();
  }

  async setPresenceEnabled(enabled: boolean): Promise<void> {
    const current = this.configValue;
    await this.applyConfig(sanitizeConfig({ ...current, presence: { ...current.presence, enabled } }, current));
  }

  async setWidgetEnabled(enabled: boolean): Promise<void> {
    const config = this.configValue;
    await this.applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, enabled } }, config));
  }

  async rotateWidgetKey(): Promise<void> {
    await this.applyConfig(withGeneratedWidgetKey(this.configValue));
  }

  async reconnectPresence(): Promise<void> {
    this.stopPresence();
    await this.syncPresence(true);
  }

  warmUsage(): void {
    void this.store.get().catch(() => {});
  }

  async usageStats(): Promise<UsageStats> {
    return await this.store.get();
  }

  invalidateUsage(): void {
    this.store.invalidate();
  }

  async panelState(): Promise<PanelState> {
    this.reloadConfig();
    const stats = await this.store.get();
    const ctx = this.deps.facts.context();
    const config = this.configValue;
    const { processes, chosen, local } = this.selection();
    const localContext = local && ctx
      ? await this.variableContext(ctx, processes.length, 5000, stats).catch(() => undefined)
      : undefined;
    return buildPanelState({
      config,
      stats,
      processes,
      selected: chosen ?? this.self,
      local,
      localContext,
      cwd: ctx?.cwd,
      presenceState: this.presenceState,
      presenceError: this.presenceError,
      widgetStatus: this.deps.widget.status(),
      startOfSession: this.deps.facts.snapshot().startedAt,
      configPath: configPath(),
      cachePath: usageCachePath(),
      sessionDirs: this.scannedDirs(),
    });
  }

  async panelSave(body: unknown): Promise<{ ok: boolean }> {
    this.reloadConfig();
    const config = this.configValue;
    const patch = isRecord(body) ? body : {};
    const next = sanitizeConfig(
      {
        ...config,
        presence: { ...config.presence, ...(isRecord(patch.presence) ? patch.presence : {}) },
        widget: { ...config.widget, ...(isRecord(patch.widget) ? patch.widget : {}) },
        usage: patch.usage ?? config.usage,
      },
      config,
    );
    await this.applyConfig(next);
    return { ok: true };
  }

  async panelSource(body: unknown): Promise<{ ok: boolean }> {
    this.reloadConfig();
    const config = this.configValue;
    const source = isRecord(body) ? body.source : undefined;
    await this.applyConfig(sanitizeConfig({ ...config, source }, config));
    return { ok: true };
  }

  async panelWidget(body: unknown): Promise<{ ok: boolean; error?: string; key?: string }> {
    this.reloadConfig();
    const action = isRecord(body) ? body.action : undefined;
    if (action !== "regenerate") return { ok: false, error: "unknown action" };
    await this.applyConfig(withGeneratedWidgetKey(this.configValue));
    return { ok: true, key: this.configValue.widget.key };
  }
}
