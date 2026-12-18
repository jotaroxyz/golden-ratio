import { existsSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hostSessionsDir, subagentSessionsDir, usageCachePath } from "../paths.ts";
import type { SessionFacts } from "../session-facts.ts";
import { generateWidgetKey, loadConfigSnapshot, sanitizeConfig, saveConfig, type FlexConfig } from "./config.ts";
import type { ProcessInfo } from "./processes.ts";
import { transcriptTotals, type UsageTotals } from "./totals.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import type { VariableContext } from "./variables.ts";
import { gitBranch } from "./runtime.ts";

const contains = (directory: string, path: string): boolean => {
  const part = relative(directory, path);
  return part === "" || (!part.startsWith("..") && !isAbsolute(part));
};

export interface FlexActivityDeps {
  facts: SessionFacts;
  reportError: (error: unknown) => void;
  syncPresence: (push: boolean) => Promise<void>;
  syncWidget: (options?: { refresh?: boolean }) => Promise<void>;
  publishSelfProcess: () => void;
  getProcesses: () => ProcessInfo[];
  getSelf: () => ProcessInfo | undefined;
}

/** Usage cache, config snapshot, variable context, and refresh/selection timers. */
export class FlexActivity {
  readonly store: UsageStore;
  private configValue: FlexConfig = sanitizeConfig(undefined);
  private configStamp: string | undefined;
  private stopped = false;
  private refreshTimer?: NodeJS.Timeout;
  private selectionTimer?: NodeJS.Timeout;

  constructor(private readonly deps: FlexActivityDeps) {
    this.store = createUsageStore({
      dirs: () => this.scannedDirs(),
      cachePath: usageCachePath(),
    });
  }

  config(): FlexConfig {
    return this.configValue;
  }

  isStopped(): boolean {
    return this.stopped;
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
    processes = this.deps.getProcesses().length,
    statsAgeMs = 5000,
    stats?: UsageStats,
    light = false,
    sessionTotals?: UsageTotals,
  ): Promise<VariableContext> {
    const contextUsage = ctx.getContextUsage();
    const info = this.deps.getSelf();
    const snapshot = this.deps.facts.snapshot();
    const totals = sessionTotals ?? transcriptTotals(ctx.sessionManager.getEntries());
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

  clearTimers(): void {
    clearInterval(this.refreshTimer);
    clearInterval(this.selectionTimer);
    this.refreshTimer = undefined;
    this.selectionTimer = undefined;
  }

  beginSession(): void {
    this.stopped = false;
    this.reloadConfig();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
  }

  intervalMs(): number {
    return Math.max(15, this.configValue.presence.updateIntervalSec) * 1000;
  }

  startRefreshTimer(): void {
    clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => {
      void (async () => {
        this.reloadConfig();
        await this.deps.syncPresence(true);
        await this.deps.syncWidget();
      })().catch(this.deps.reportError);
    }, this.intervalMs());
    this.refreshTimer.unref();
  }

  reloadConfig(): void {
    const snapshot = loadConfigSnapshot();
    if (snapshot.stamp === this.configStamp) return;
    if (this.stopped) return;
    const intervalChanged = snapshot.config.presence.updateIntervalSec !== this.configValue.presence.updateIntervalSec;
    this.configValue = snapshot.config;
    this.configStamp = snapshot.stamp;
    if (intervalChanged && this.deps.facts.snapshot().interactive) this.startRefreshTimer();
  }

  startTimers(): void {
    this.startRefreshTimer();
    clearInterval(this.selectionTimer);
    // Ownership is checked faster than the card refreshes so a window switch hands over quickly.
    this.selectionTimer = setInterval(() => {
      void (async () => {
        this.reloadConfig();
        await this.deps.syncPresence(false);
        // Ownership is rechecked here; the snapshot itself only rebuilds on presence refresh.
        await this.deps.syncWidget({ refresh: false });
      })().catch(this.deps.reportError);
    }, 5000);
    this.selectionTimer.unref();
  }

  async applyConfig(next: FlexConfig): Promise<void> {
    const normalized = next.widget.enabled && !next.widget.key
      ? sanitizeConfig({ ...next, widget: { ...next.widget, key: generateWidgetKey() } }, next)
      : next;
    await saveConfig(normalized);
    // Pair the snapshot with its own stamp; another writer between the two cannot stale-cache us.
    const loaded = loadConfigSnapshot();
    this.configValue = loaded.config;
    this.configStamp = loaded.stamp;
    if (this.deps.facts.snapshot().interactive) this.startRefreshTimer();
    this.deps.publishSelfProcess();
    if (this.stopped || !this.deps.facts.snapshot().interactive) return;
    await this.deps.syncPresence(true);
    await this.deps.syncWidget().catch(this.deps.reportError);
  }
}
