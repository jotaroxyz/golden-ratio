import { existsSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openBrowser } from "../web.ts";
import { clockTime } from "../format.ts";
import { configPath, hostSessionsDir, projectLabel, subagentDir, subagentSessionsDir, usageCachePath } from "../paths.ts";
import type { SessionFacts, SessionIdentity } from "../session-facts.ts";
import { isRecord } from "../util.ts";
import { buildPanelState, type PanelState } from "./panel-state.ts";
import { applyConfigPatch, generateWidgetKey, isValidClientId, loadConfigSnapshot, sanitizeConfig, updateFlexConfig, type FlexConfig } from "./config.ts";
import { createPresenceLock, listProcesses, presenceLockPath, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo } from "./processes.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { gitBranch } from "./runtime.ts";
import { addTotals, emptyTotals, transcriptTotals, type UsageTotals } from "../session.ts";
import { listSessionFiles, mapConcurrent, READ_CONCURRENCY } from "./sessions.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import { parseSessionFile } from "./usage-parser.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, type VariableContext } from "./variables.ts";
import { buildWidgetPayload, widgetLocalUrl, startWidgetServer, type WidgetServer } from "./widget.ts";
import { startPanel, type Panel } from "./web/server.ts";

type PanelResponse = { ok: boolean; error?: string; key?: string };

const contains = (directory: string, path: string): boolean => {
	const rel = relative(directory, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const CHILD_REFRESH_MS = 5000;
const CHILD_RETRY_MS = 1000;
const WIDGET_RETRY_MS = 500;
type CachedChildSession = { size: number; mtimeMs: number; totals: UsageTotals };

export interface FlexCoordinatorDeps {
	facts: SessionFacts;
	reportError: (error: unknown) => void;
	clearError: () => void;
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
	private readonly presence: DiscordPresence;
	private readonly offs: (() => void)[] = [];
	private configValue = sanitizeConfig(undefined);
	private configStamp?: string;
	private stopped = false;
	private self?: ProcessInfo;
	private presenceEpoch = 0;
	private readonly childSessions = new Map<string, CachedChildSession>();
	private readonly sessionChildren = new Map<string, { totals: UsageTotals; refreshedAt: number }>();
	private readonly childRefreshes = new Map<string, Promise<void>>();
	private readonly childDirty = new Set<string>();
	private readonly childRetry = new Set<string>();
	private readonly childEpochs = new Map<string, number>();
	private childActivation = 0;
	private childRetryTimer?: NodeJS.Timeout;
	private snapshotRevision = 0;
	private selfSignature = "";
	private branchCache?: { cwd: string; branch: string; at: number };
	private publishedSelf?: { signature: string; at: number };
	private selectionCache?: FlexSelection;
	private timers: NodeJS.Timeout[] = [];
	private updateTimer?: NodeJS.Timeout;
	private widgetRetryTimer?: NodeJS.Timeout;
	private widgetServer?: WidgetServer;
	private widgetError = "";
	private reportedWidgetError = "";
	private reportedPresenceError = "";
	private widgetSnapshotAt = 0;
	private widgetGeneration = 0;
	private widgetRun?: Promise<void>;
	private panelValue?: Panel;
	private panelOpening?: { generation: number; promise: Promise<Panel | undefined> };
	private panelGeneration = 0;

	constructor(private readonly deps: FlexCoordinatorDeps) {
		this.store = createUsageStore({ dirs: () => this.scannedDirs(), cachePath: usageCachePath() });
		this.presence = new DiscordPresence(() => this.presenceChanged());
		const { facts } = deps;
		this.offs.push(
			facts.on("session_start", () => this.beginSession()),
			facts.on("input", ({ source }) => void (source !== "extension" && facts.snapshot().interactive && this.publishSelfProcess())),
			facts.on("before_agent_start", ({ messageType }) => void (messageType === "user" && this.touch(400))),
			facts.on("agent_start", () => this.refreshRunState()),
			facts.on("session_tree", ({ ctx }) => this.sessionTreeChanged(ctx)),
			facts.on("agent_settled", () => {
				this.invalidateChildTotals();
				this.touch(500);
			}),
			facts.on("model_select", () => this.touch(300)),
			facts.on("thinking_level_select", () => this.touch(300)),
			facts.on("session_info_changed", () => this.touch(300)),
			facts.on("session_shutdown", () => this.endSession()),
		);
	}

	private isStopped(): boolean {
		return this.stopped;
	}

	private presenceChanged(): void {
		try {
			this.publishSelfProcess();
			if (this.presence.state === "connected") this.reportedPresenceError = "";
			else if (this.presence.state === "error" && this.presence.error && this.presence.error !== this.reportedPresenceError) {
				this.reportedPresenceError = this.presence.error;
				try { this.deps.facts.context()?.ui.notify(`discord presence: ${this.reportedPresenceError}`, "warning"); } catch {}
			}
		} catch (error) {
			this.deps.reportError(error);
		}
	}

	private touch(delay: number): void {
		if (!this.deps.facts.snapshot().interactive) return;
		this.publishSelfProcess();
		this.scheduleUpdate(delay);
	}

	private branchFor(cwd: string): string {
		const now = Date.now();
		if (this.branchCache?.cwd === cwd && now - this.branchCache.at < 5000) return this.branchCache.branch;
		const branch = gitBranch(cwd);
		this.branchCache = { cwd, branch, at: now };
		return branch;
	}

	private effectivePresenceFor({ chosen, local }: FlexSelection): { state: PresenceState; error: string; local: boolean } {
		const profile = this.configValue.presence;
		if (profile.enabled && profile.clientId && !isValidClientId(profile.clientId)) {
			return { state: "error", error: "invalid Discord application id", local };
		}
		if (local) return { state: this.presence.state, error: this.presence.error ?? "", local: true };
		if (!profile.enabled || !isValidClientId(profile.clientId)) return { state: "off", error: "", local: false };
		return { state: chosen?.presence ?? "off", error: chosen?.presenceError ?? "", local: false };
	}

	private effectiveWidgetFor({ chosen, local }: FlexSelection): { running: boolean; error?: string; snapshotAt?: number } {
		if (local || !chosen) {
			return {
				running: Boolean(this.widgetServer && !this.widgetServer.closed()),
				error: this.widgetError || undefined,
				snapshotAt: this.widgetSnapshotAt || undefined,
			};
		}
		return {
			running: Boolean(chosen.widget?.running),
			error: chosen.widget?.error,
			snapshotAt: chosen.widget?.snapshotAt,
		};
	}

	private async refreshRunState(): Promise<void> {
		if (!this.deps.facts.snapshot().interactive) return;
		clearTimeout(this.updateTimer);
		this.updateTimer = undefined;
		this.publishSelfProcess();
		await this.syncPresence(true);
		await this.syncWidget().catch(this.deps.reportError);
	}

	config = (): FlexConfig => this.configValue;
	presencePublicState = (): PresenceState => this.presence.state;
	effectivePresence = (): { state: PresenceState; error: string; local: boolean } => this.effectivePresenceFor(this.selection());
	effectivePresenceState = (): PresenceState => this.effectivePresence().state;
	activeProcesses = (): ProcessInfo[] => listProcesses(Date.now(), this.self);
	warmUsage = (): void => void this.store.get().catch(() => {});
	invalidateUsage = (): void => {
		this.store.invalidate();
		this.snapshotRevision++;
	};
	usageStats = (): Promise<UsageStats> => this.store.get();
	async refreshUsage(): Promise<UsageStats> {
		this.invalidateUsage();
		this.invalidateChildTotals();
		await this.syncPresence(true);
		await this.syncWidget({ refresh: true }).catch(this.deps.reportError);
		return this.usageStats();
	}
	adoptContext(ctx: ExtensionContext): void {
		this.deps.facts.setContext(ctx);
		this.reloadConfig();
	}

	scannedDirs(): string[] {
		// The active session may live outside the default tree (--session-dir); include it without re-walking the default tree.
		const current = this.deps.facts.context()?.sessionManager.getSessionDir();
		const sessions = hostSessionsDir();
		const subagents = subagentSessionsDir();
		const outside = current && !contains(sessions, current) && !contains(subagents, current);
		return [sessions, ...(existsSync(subagents) ? [subagents] : []), ...(outside ? [current] : []), ...this.configValue.usage.extraSessionDirs];
	}

	async variableContext(
		ctx: ExtensionContext,
		processes = this.activeProcesses().length,
		statsAgeMs = 5000,
		stats?: UsageStats,
		light = false,
		sessionTotals?: UsageTotals,
	): Promise<VariableContext> {
		const statsValue = stats ?? (light ? await this.store.getSummary(statsAgeMs) : await this.store.get(statsAgeMs));
		const contextUsage = ctx.getContextUsage();
		const info = this.self;
		const snapshot = this.deps.facts.snapshot();
		const totals = sessionTotals ?? this.sessionTotals(ctx);
		return {
			stats: statsValue,
			model: info?.model || snapshot.model?.id,
			provider: info?.provider || snapshot.provider,
			project: info?.project || projectLabel(snapshot.cwd),
			cwd: info?.cwd || snapshot.cwd,
			sessionName: info?.sessionName ?? snapshot.sessionName,
			sessionId: info?.sessionId ?? snapshot.sessionId,
			session: totals,
			context: contextUsage ? { tokens: contextUsage.tokens, percent: contextUsage.percent, window: contextUsage.contextWindow } : undefined,
			thinking: info?.thinking || snapshot.thinking,
			gitBranch: info?.branch ?? this.branchFor(snapshot.cwd),
			processes,
			startedAt: snapshot.startedAt,
		};
	}

	private invalidateChildTotals(sessionId = this.deps.facts.snapshot().sessionId): void {
		if (!sessionId) return;
		this.childEpochs.set(sessionId, (this.childEpochs.get(sessionId) ?? 0) + 1);
		const cached = this.sessionChildren.get(sessionId);
		if (cached) cached.refreshedAt = 0;
		this.childDirty.add(sessionId);
	}

	private async scanChildTotals(sessionId: string): Promise<UsageTotals> {
		const activation = this.childActivation;
		const directory = subagentDir(sessionId);
		const files = await listSessionFiles([directory]);
		if (activation !== this.childActivation) return emptyTotals();
		const present = new Set(files.map((file) => file.path));
		for (const path of this.childSessions.keys()) {
			if (!present.has(path) && !existsSync(path)) this.childSessions.delete(path);
		}
		const parsed = await mapConcurrent(files, READ_CONCURRENCY, async (file) => {
			if (activation !== this.childActivation) return undefined;
			const cached = this.childSessions.get(file.path);
			if (cached && cached.size === file.size && cached.mtimeMs === file.mtimeMs) return cached;
			// Always parse changed child files from the beginning so an in-place rewrite cannot poison
			// an incremental cursor, and retain last-good totals on a transient read/parse failure.
			const { parsed: session } = await parseSessionFile({ path: file.path, size: file.size, mtimeMs: file.mtimeMs });
			if (activation !== this.childActivation) return undefined;
			if (!session) {
				this.childRetry.add(sessionId);
				return cached;
			}
			const totals = emptyTotals();
			for (const bucket of Object.values(session.days)) addTotals(totals, bucket);
			const next: CachedChildSession = { size: file.size, mtimeMs: file.mtimeMs, totals };
			this.childSessions.set(file.path, next);
			return next;
		});
		if (activation !== this.childActivation) return emptyTotals();
		const totals = emptyTotals();
		for (const file of parsed) if (file) addTotals(totals, file.totals);
		return totals;
	}

	private scheduleChildRefresh(sessionId: string): void {
		if (!sessionId || this.stopped) return;
		const cached = this.sessionChildren.get(sessionId);
		if (cached && Date.now() - cached.refreshedAt < CHILD_REFRESH_MS) return;
		if (this.childRefreshes.has(sessionId)) return;
		const activation = this.childActivation;
		const identity: SessionIdentity = this.deps.facts.identity();
		const epoch = this.childEpochs.get(sessionId) ?? 0;
		this.childDirty.delete(sessionId);
		this.childRetry.delete(sessionId);
		const run = this.scanChildTotals(sessionId).then((totals) => {
			if (this.stopped || activation !== this.childActivation || !this.deps.facts.isCurrent(identity)) return;
			if (this.deps.facts.snapshot().sessionId !== sessionId) return;
			if ((this.childEpochs.get(sessionId) ?? 0) !== epoch) return;
			const previous = this.sessionChildren.get(sessionId)?.totals;
			const retry = this.childRetry.delete(sessionId);
			const changed = previous ? JSON.stringify(previous) !== JSON.stringify(totals) : Object.values(totals).some((value) => value !== 0);
			const refreshedAt = retry ? Date.now() - CHILD_REFRESH_MS + CHILD_RETRY_MS : Date.now();
			this.sessionChildren.set(sessionId, { totals, refreshedAt });
			if (retry) this.scheduleChildRetry(sessionId);
			if (changed) this.snapshotRevision++;
			if (!changed || !this.deps.facts.isCurrent(identity)) return;
			this.publishSelfProcess();
			if (this.deps.facts.snapshot().interactive) this.scheduleUpdate(500);
		}).catch((error) => {
			if (activation === this.childActivation && !this.stopped) this.deps.reportError(error);
		}).finally(() => {
			if (this.childRefreshes.get(sessionId) === run) this.childRefreshes.delete(sessionId);
			if (!this.stopped && activation === this.childActivation && this.deps.facts.isCurrent(identity)
				&& this.deps.facts.snapshot().sessionId === sessionId && this.childDirty.has(sessionId)) {
				this.scheduleChildRefresh(sessionId);
			}
		});
		this.childRefreshes.set(sessionId, run);
	}

	private scheduleChildRetry(sessionId: string): void {
		clearTimeout(this.childRetryTimer);
		this.childRetryTimer = setTimeout(() => {
			this.childRetryTimer = undefined;
			if (this.stopped || !this.deps.facts.snapshot().interactive || this.deps.facts.snapshot().sessionId !== sessionId) return;
			this.publishSelfProcess();
		}, CHILD_RETRY_MS).unref();
	}

	private sessionTotals(ctx: ExtensionContext): UsageTotals {
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const totals = transcriptTotals(manager.getEntries());
		const children = this.sessionChildren.get(sessionId)?.totals;
		if (children) addTotals(totals, children);
		if (!this.stopped) this.scheduleChildRefresh(sessionId);
		return totals;
	}

	selection(): FlexSelection {
		if (this.selectionCache) return this.selectionCache;
		const processes = this.activeProcesses();
		const chosen = selectProcess(processes, this.configValue.source);
		const value: FlexSelection = { processes, chosen, local: !chosen || chosen.pid === process.pid };
		this.selectionCache = value;
		queueMicrotask(() => {
			if (this.selectionCache === value) this.selectionCache = undefined;
		});
		return value;
	}

	widgetStatusText(): string {
		const widget = this.configValue.widget;
		if (!widget.enabled) return "widget off";
		const status = this.effectiveWidgetFor(this.selection());
		const snapshot = status.snapshotAt ? ` · snapshot ${clockTime(new Date(status.snapshotAt))}` : "";
		if (status.running) return `widget on · ${widgetLocalUrl(widget.port, widget.key)}${snapshot}`;
		return status.error ? `widget error (${status.error})` : "widget starting";
	}

	private stopPresence(): void {
		this.presenceEpoch++;
		this.presence.stop();
		this.lock.release();
	}

	private reportWidgetError(generation: number, error: unknown): boolean {
		if (generation !== this.widgetGeneration) return false;
		const message = error instanceof Error ? error.message : String(error);
		const isNew = message !== this.reportedWidgetError;
		this.widgetError = this.reportedWidgetError = message;
		if (isNew) this.deps.reportError(new Error(`widget endpoint: ${message}`));
		return true;
	}

	private widgetStop(): void {
		this.widgetGeneration++;
		clearTimeout(this.widgetRetryTimer);
		this.widgetRetryTimer = undefined;
		const wasRunning = this.widgetServer !== undefined;
		this.widgetServer?.close();
		Object.assign(this, { widgetServer: undefined, widgetSnapshotAt: 0 });
		if (wasRunning && this.self && !this.stopped) this.publishSelfProcess();
	}

	async sessionTreeChanged(ctx: ExtensionContext): Promise<void> {
		this.deps.facts.setContext(ctx);
		this.invalidateChildTotals(ctx.sessionManager.getSessionId());
		this.reloadConfig();
		await this.refreshRunState();
	}

	clearTimers(): void {
		for (const timer of this.timers.splice(0)) clearInterval(timer);
		clearTimeout(this.updateTimer);
		this.updateTimer = undefined;
		clearTimeout(this.childRetryTimer);
		this.childRetryTimer = undefined;
		clearTimeout(this.widgetRetryTimer);
		this.widgetRetryTimer = undefined;
	}

	private async tick(push: boolean, refreshWidget?: boolean): Promise<void> {
		this.reloadConfig();
		const presenceActive = this.configValue.presence.enabled && isValidClientId(this.configValue.presence.clientId);
		const processes = presenceActive || this.configValue.widget.enabled ? this.activeProcesses() : undefined;
		await this.syncPresence(push, processes);
		await this.syncWidget(refreshWidget === false ? { refresh: false, processes } : { processes });
	}

	private startTimers(): void {
		this.clearTimers();
		let busy = false;
		const run = (push: boolean, refreshWidget?: boolean): void => {
			if (busy) return;
			busy = true;
			void this.tick(push, refreshWidget).catch((error) => this.deps.reportError(error)).finally(() => { busy = false; });
		};
		this.timers.push(
			setInterval(() => run(true), Math.max(15, this.configValue.presence.updateIntervalSec) * 1000).unref(),
			// Ownership is checked faster than the card refreshes so a window switch hands over quickly.
			// Ownership is rechecked here; the snapshot itself only rebuilds on presence refresh.
			setInterval(() => run(false, false), 5000).unref(),
			setInterval(() => this.publishSelfProcess(), 15_000).unref(),
		);
	}

	reloadConfig(): void {
		if (this.stopped) return;
		const snapshot = (() => {
			try {
				return loadConfigSnapshot();
			} catch (error) {
				this.deps.reportError(error);
			}
		})();
		if (!snapshot || snapshot.stamp === this.configStamp) return;
		const intervalChanged = snapshot.config.presence.updateIntervalSec !== this.configValue.presence.updateIntervalSec;
		Object.assign(this, { configValue: snapshot.config, configStamp: snapshot.stamp });
		this.selectionCache = undefined;
		this.snapshotRevision++;
		this.deps.clearError();
		if (intervalChanged && this.deps.facts.snapshot().interactive) this.startTimers();
	}

	scheduleUpdate(delay = 600): void {
		clearTimeout(this.updateTimer);
		this.updateTimer = setTimeout(() => {
			void this.syncPresence(true).catch(this.deps.reportError);
			void this.syncWidget().catch(this.deps.reportError);
		}, delay).unref();
	}

	private teardown(): void {
		this.clearTimers();
		this.stopPresence();
		this.childActivation++;
		this.childSessions.clear();
		this.sessionChildren.clear();
		this.childRefreshes.clear();
		this.childDirty.clear();
		this.childRetry.clear();
		this.childEpochs.clear();
		this.snapshotRevision++;
		this.self = undefined;
		this.selfSignature = "";
		this.branchCache = undefined;
		this.publishedSelf = undefined;
		this.selectionCache = undefined;
		this.widgetStop();
		this.closePanel();
	}

	private beginSession(): void {
		this.teardown();
		this.widgetError = this.reportedWidgetError = "";
		this.stopped = false;
		this.reloadConfig();
		if (!this.deps.facts.snapshot().interactive) return;
		this.invalidateChildTotals();
		this.publishSelfProcess();
		this.startTimers();
		void this.syncWidget().catch(this.deps.reportError);
		if (this.configValue.presence.enabled && isValidClientId(this.configValue.presence.clientId)) {
			void this.syncPresence(true).catch(this.deps.reportError);
		}
	}

	private endSession(): void {
		this.stopped = true;
		this.teardown();
		removeProcess();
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
			const sessionTotals = totals ?? this.sessionTotals(ctx);
			const info: ProcessInfo = {
				pid: process.pid,
				sessionId: snapshot.sessionId,
				sessionName: snapshot.sessionName,
				model: snapshot.model?.id ?? "",
				provider: snapshot.model?.provider ?? "",
				project: projectLabel(snapshot.cwd),
				cwd: snapshot.cwd,
				branch: this.branchFor(snapshot.cwd),
				thinking: snapshot.thinking,
				contextPercent: ctx.getContextUsage()?.percent ?? null,
				sessionTokens: sessionTotals.total,
				sessionCost: sessionTotals.cost,
				streaming: snapshot.working,
				lastActivity: snapshot.lastActivity,
				startedAt: snapshot.startedAt,
				updatedAt: Date.now(),
				presence: this.presence.state,
				presenceError: this.presence.error ?? "",
				widget: {
					running: Boolean(this.widgetServer && !this.widgetServer.closed()),
					...(this.widgetError ? { error: this.widgetError } : {}),
					...(this.widgetSnapshotAt ? { snapshotAt: this.widgetSnapshotAt } : {}),
					port: this.configValue.widget.port,
				},
			};
			const signature = JSON.stringify({ ...info, updatedAt: 0 });
			if (this.selfSignature !== signature) {
				this.selfSignature = signature;
				this.snapshotRevision++;
			}
			this.self = info;
			if (this.publishedSelf?.signature === signature && info.updatedAt - this.publishedSelf.at < 10_000) return;
			publish(info);
			this.publishedSelf = { signature, at: info.updatedAt };
		} catch (error) {
			this.deps.reportError(error);
		}
	}

	private async pushActivity(ctx: ExtensionContext, processes: number, epoch: number, session: SessionIdentity): Promise<void> {
		try {
			// Session fields are live; all-time/day totals can lag two minutes without anyone noticing,
			// and that turns the only expensive part (walking the session tree) into a rare scan.
			const revision = this.snapshotRevision;
			const totals = this.sessionTotals(ctx);
			const vars = buildVariables(await this.variableContext(ctx, processes, 120_000, undefined, true, totals));
			const profile = this.configValue.presence;
			if (this.stopped || epoch !== this.presenceEpoch || !this.deps.facts.isCurrent(session)
				|| !profile.enabled || !isValidClientId(profile.clientId)) return;
			if (revision !== this.snapshotRevision) {
				if (this.deps.facts.snapshot().interactive) this.scheduleUpdate(0);
				return;
			}
			if (this.presence.clientId !== profile.clientId || this.presence.state === "off" || this.presence.state === "error") {
				this.presence.start(profile.clientId);
			}
			this.presence.setActivity(buildActivity(profile, vars, this.deps.facts.snapshot().startedAt));
			this.publishSelfProcess();
		} catch (error) {
			this.deps.reportError(error);
		}
	}

	async syncPresence(push: boolean, processes?: ProcessInfo[]): Promise<void> {
		const ctx = this.deps.facts.context();
		if (this.stopped || !this.deps.facts.snapshot().interactive || !ctx) return;
		const config = this.configValue;
		if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) return this.stopPresence();
		const active = processes ?? this.activeProcesses();
		// Another process owns presence; a previous owner must stop pushing.
		if (selectProcess(active, config.source)?.pid !== process.pid || !this.lock.claim()) return this.stopPresence();
		if (this.presence.state === "off" || push) await this.pushActivity(ctx, active.length, ++this.presenceEpoch, this.deps.facts.identity());
	}

	private scheduleWidgetRetry(): void {
		if (this.stopped || this.widgetRetryTimer) return;
		this.widgetRetryTimer = setTimeout(() => {
			this.widgetRetryTimer = undefined;
			if (this.stopped) return;
			void this.syncWidget().catch(this.deps.reportError);
		}, WIDGET_RETRY_MS).unref();
	}

	private retryableWidgetConflict(error: unknown, port: number): boolean {
		if (!isRecord(error) || error.code !== "EADDRINUSE") return false;
		return this.activeProcesses().some((entry) => entry.pid !== process.pid
			&& entry.widget?.running === true
			&& (entry.widget.port === undefined || entry.widget.port === port));
	}

	private async reconcileWidget(options: { refresh?: boolean; processes?: ProcessInfo[] } = {}): Promise<void> {
		const ctx = this.deps.facts.context();
		const session = this.deps.facts.identity();
		const generation = this.widgetGeneration;
		const aborted = (): boolean => this.stopped || !this.deps.facts.isCurrent(session)
			|| generation !== this.widgetGeneration || !this.deps.facts.snapshot().interactive;
		if (aborted() || !ctx) return;
		let widget = this.configValue.widget;
		if (!widget.enabled) {
			if (generation === this.widgetGeneration) this.widgetStop();
			return;
		}
		if (!widget.key) {
			await this.commitConfig((current) => current, false);
			if (aborted()) return;
			widget = this.configValue.widget;
			if (!widget.enabled) {
				if (generation === this.widgetGeneration) this.widgetStop();
				return;
			}
		}
		const processes = options.processes ?? this.activeProcesses();
		const chosen = selectProcess(processes, this.configValue.source);
		if (chosen && chosen.pid !== process.pid) {
			if (generation === this.widgetGeneration) this.widgetStop();
			return;
		}
		let needsSnapshot = options.refresh !== false;
		let startGeneration = generation;
		const existing = this.widgetServer;
		if (existing && !existing.closed() && existing.port === widget.port && existing.key === widget.key) {
			this.widgetError = this.reportedWidgetError = "";
		} else {
			if (existing) this.widgetStop();
			startGeneration = ++this.widgetGeneration;
			try {
				const server = await startWidgetServer({
					port: widget.port,
					key: widget.key,
					onError: (error) => {
						if (this.reportWidgetError(startGeneration, error)) this.widgetStop();
					},
				});
				const latestWidget = this.configValue.widget;
				if (this.stopped || !this.deps.facts.isCurrent(session) || !this.deps.facts.snapshot().interactive
					|| startGeneration !== this.widgetGeneration || !latestWidget.enabled
					|| latestWidget.port !== widget.port || latestWidget.key !== widget.key) {
					server.close();
					return;
				}
				this.widgetServer = server;
				this.widgetError = this.reportedWidgetError = "";
				needsSnapshot = true;
				this.publishSelfProcess();
			} catch (error) {
				if (this.stopped || !this.deps.facts.isCurrent(session) || startGeneration !== this.widgetGeneration) return;
				if (this.retryableWidgetConflict(error, widget.port)) {
					this.scheduleWidgetRetry();
					return;
				}
				this.reportWidgetError(startGeneration, error);
				return;
			}
		}
		if (!needsSnapshot) return;
		const revision = this.snapshotRevision;
		const fresh = await this.variableContext(ctx, processes.length, 120_000, undefined, true);
		const latest = this.configValue.widget;
		const server = this.widgetServer;
		if (this.stopped || !this.deps.facts.isCurrent(session) || startGeneration !== this.widgetGeneration
			|| !latest.enabled || latest.port !== widget.port || latest.key !== widget.key
			|| !server || server.closed() || server.port !== widget.port || server.key !== widget.key) {
			if (server && this.widgetServer === server) this.widgetStop();
			else if (server) server.close();
			return;
		}
		if (revision !== this.snapshotRevision) {
			this.scheduleUpdate(0);
			return;
		}
		server.setSnapshot(buildWidgetPayload(fresh));
		this.widgetSnapshotAt = Date.now();
		this.publishSelfProcess();
	}

	async syncWidget(options: { refresh?: boolean; processes?: ProcessInfo[] } = {}): Promise<void> {
		const previous = this.widgetRun;
		const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() => this.reconcileWidget(options));
		this.widgetRun = run;
		try {
			await run;
		} finally {
			if (this.widgetRun === run) this.widgetRun = undefined;
		}
	}

	private adoptConfig(committed: FlexConfig): FlexConfig {
		const snapshot = loadConfigSnapshot();
		const adopted = JSON.stringify(snapshot.config) === JSON.stringify(committed) ? committed : snapshot.config;
		this.configValue = adopted;
		this.configStamp = snapshot.stamp;
		this.selectionCache = undefined;
		this.snapshotRevision++;
		this.deps.clearError();
		if (!this.stopped && this.deps.facts.snapshot().interactive) this.startTimers();
		this.publishSelfProcess();
		return adopted;
	}

	private async commitConfig(update: (current: FlexConfig) => FlexConfig, sync = true): Promise<FlexConfig> {
		const committed = await updateFlexConfig(update);
		if (this.stopped) return committed;
		const adopted = this.adoptConfig(committed);
		if (!sync || !this.deps.facts.snapshot().interactive) return adopted;
		await this.syncPresence(true);
		await this.syncWidget().catch(this.deps.reportError);
		return adopted;
	}

	async applyConfig(next: FlexConfig): Promise<void> {
		await this.commitConfig(() => next);
	}

	private setEnabled = (section: "presence" | "widget", enabled: boolean): Promise<void> =>
		this.commitConfig((current) => ({ ...current, [section]: { ...current[section], enabled } })).then(() => {});

	setPresenceEnabled = (enabled: boolean): Promise<void> => this.setEnabled("presence", enabled);
	setWidgetEnabled = (enabled: boolean): Promise<void> => this.setEnabled("widget", enabled);
	rotateWidgetKey = (): Promise<void> => this.commitConfig((current) => ({ ...current, widget: { ...current.widget, key: generateWidgetKey() } })).then(() => {});

	async reconnectPresence(): Promise<void> {
		if (!this.selection().local) return;
		this.stopPresence();
		await this.syncPresence(true);
	}

	private closePanel(): void {
		this.panelGeneration++;
		this.panelOpening = undefined;
		this.panelValue?.close();
		this.panelValue = undefined;
	}

	async openPanel(ctx: ExtensionCommandContext): Promise<void> {
		this.warmUsage();
		let panel = this.panelValue;
		let owner = true;
		if (!panel || panel.closed()) {
			if (this.panelOpening) {
				owner = false;
				panel = await this.panelOpening.promise;
			} else {
				const generation = ++this.panelGeneration;
				const promise = startPanel({
					state: () => this.panelState(),
					save: (body) => this.panelSave(body),
					source: (body) => this.panelSource(body),
					widget: (body) => this.panelWidget(body),
					reconnect: () => void this.reconnectPresence().catch(this.deps.reportError),
				}).then((opened) => {
					if (generation !== this.panelGeneration || this.stopped) {
						opened.close();
						return undefined;
					}
					this.panelValue = opened;
					return opened;
				}).finally(() => {
					if (this.panelOpening?.generation === generation) this.panelOpening = undefined;
				});
				this.panelOpening = { generation, promise };
				panel = await promise;
			}
		}
		if (!owner || !panel || panel.closed()) return;
		const url = panel.url;
		ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
	}

	async panelState(): Promise<PanelState> {
		this.reloadConfig();
		const stats = await this.store.get();
		const ctx = this.deps.facts.context();
		const selection = this.selection();
		const { processes, chosen, local } = selection;
		const totals = local && ctx ? this.sessionTotals(ctx) : undefined;
		const localContext = local && ctx ? await this.variableContext(ctx, processes.length, 5000, stats, false, totals).catch(() => undefined) : undefined;
		return buildPanelState({
			config: this.configValue,
			stats,
			processes,
			selected: chosen ?? this.self,
			local,
			localContext,
			cwd: ctx?.cwd,
			presenceState: this.presence.state,
			presenceError: this.presence.error,
			effectivePresence: this.effectivePresenceFor(selection),
			widgetStatus: {
				running: this.widgetServer !== undefined,
				error: this.widgetError || undefined,
				snapshotAt: this.widgetSnapshotAt || undefined,
			},
			startOfSession: this.deps.facts.snapshot().startedAt,
			configPath: configPath(),
			cachePath: usageCachePath(),
			sessionDirs: this.scannedDirs(),
		});
	}

	async panelSave(body: unknown): Promise<PanelResponse> {
		const patch = isRecord(body) && isRecord(body.patch) ? body.patch : body;
		await this.commitConfig((current) => applyConfigPatch(current, patch));
		return { ok: true };
	}

	async panelSource(body: unknown): Promise<PanelResponse> {
		await this.commitConfig((current) => ({
			...current,
			source: isRecord(body) && (body.source === "latest" || body.source === "longest") ? body.source : current.source,
		}));
		return { ok: true };
	}

	async panelWidget(body: unknown): Promise<PanelResponse> {
		if (!isRecord(body) || body.action !== "regenerate") return { ok: false, error: "unknown action" };
		const committed = await this.commitConfig((current) => ({
			...current,
			widget: { ...current.widget, key: generateWidgetKey() },
		}));
		return { ok: true, key: committed.widget.key };
	}
}
