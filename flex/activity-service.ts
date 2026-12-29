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
import { createPresenceLock, listProcesses, presenceLockPath, presenceOwnerPid, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo } from "./processes.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { gitBranch } from "./runtime.ts";
import { addTotals, emptyTotals, transcriptTotals, type SessionHeader, type UsageTotals } from "../session.ts";
import { listSessionFiles, mapConcurrent, READ_CONCURRENCY, sameSessionRevision, type SessionRevision } from "./sessions.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import { parseSessionFile } from "./usage-parser.ts";
import { revisionFields } from "./usage-shared.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, processVariableContext, type VariableContext } from "./variables.ts";
import { buildWidgetPayload, widgetLocalUrl, startWidgetServer, type WidgetServer } from "./widget.ts";
import { startPanel, type Panel } from "./web/server.ts";

type PanelResponse = { ok: boolean; error?: string; key?: string };

const contains = (directory: string, path: string): boolean => {
	const rel = relative(directory, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const presenceProfileKey = (presence: FlexConfig["presence"]): string =>
	JSON.stringify({ ...presence, updateIntervalSec: 0, sessionSwitchIntervalSec: 0 });

const CHILD_REFRESH_MS = 5000;
const CHILD_RETRY_MS = 1000;
const WIDGET_RETRY_MS = 500;
type CachedChildSession = SessionRevision & { totals: UsageTotals };

type TranscriptManager = ExtensionContext["sessionManager"] & Partial<{
	getHeader: () => SessionHeader | null;
	getEntryCount: () => number;
	getLeafId: () => string | null;
	getLeafEntry: () => object | undefined;
}>;
type TranscriptSource =
	| {
		mode: "count";
		manager: TranscriptManager;
		sessionId: string;
		header: SessionHeader | null | undefined;
		headerKey: string;
		count: number;
		leafId: string | null | undefined;
		leafEntry: object | undefined;
	}
	| {
		mode: "entries";
		manager: TranscriptManager;
		sessionId: string;
		header: SessionHeader | null | undefined;
		headerKey: string;
		entries: readonly unknown[];
	};

const headerKeyOf = (header: SessionHeader | null | undefined): string =>
	header ? `${header.type}\0${header.id ?? ""}\0${header.version ?? ""}\0${header.cwd ?? ""}\0${header.timestamp ?? ""}\0${header.parentSession ?? ""}` : "";
const sameEntries = (left: readonly unknown[], right: readonly unknown[]): boolean =>
	left.length === right.length && right.every((entry, index) => left[index] === entry);
const sameTranscriptSource = (cached: TranscriptSource | undefined, current: TranscriptSource): boolean => {
	if (!cached || cached.mode !== current.mode || cached.manager !== current.manager
		|| cached.sessionId !== current.sessionId || cached.headerKey !== current.headerKey) return false;
	if (cached.mode === "count" && current.mode === "count") {
		return cached.count === current.count && cached.leafId === current.leafId && cached.leafEntry === current.leafEntry;
	}
	return cached.mode === "entries" && current.mode === "entries" && sameEntries(cached.entries, current.entries);
};
const sameUsageTotals = (left: UsageTotals | undefined, right: UsageTotals | undefined): boolean =>
	left === right || (left !== undefined && right !== undefined
		&& left.input === right.input && left.output === right.output && left.cacheRead === right.cacheRead
		&& left.cacheWrite === right.cacheWrite && left.reasoning === right.reasoning && left.total === right.total
		&& left.cost === right.cost && left.messages === right.messages);

interface FlexCoordinatorDeps {
	facts: SessionFacts;
	reportError: (error: unknown) => void;
	clearError: () => void;
}

interface FlexSelection {
	processes: ProcessInfo[];
	chosen?: ProcessInfo;
	local: boolean;
}

interface PresencePlan {
	count: number;
	target?: ProcessInfo;
	changed: boolean;
	slotDue: boolean;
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
	private lastTargetPid?: number;
	private lastSwitchedAt = 0;
	private switchTimer?: NodeJS.Timeout;
	private presenceRun?: Promise<void>;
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
	private transcriptCache?: { source: TranscriptSource; totals: UsageTotals };
	private publishedSelf?: {
		signature: string;
		baseSignature: string;
		at: number;
		transcriptSource?: TranscriptSource;
		childTotals?: UsageTotals;
	};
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
		this.presence = new DiscordPresence(() => this.presenceChanged(), () => this.lock.owned());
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
			const state = this.presence.state;
			if (state === "connecting") {
				clearTimeout(this.switchTimer);
				this.switchTimer = undefined;
			} else if (state === "connected" && this.switchTimer === undefined) {
				this.armSwitchTimer(this.activeProcesses().length);
			}
			if (state === "connected") this.reportedPresenceError = "";
			else if (state === "error" && this.presence.error && this.presence.error !== this.reportedPresenceError) {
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

	private effectivePresenceFor({ processes, local }: FlexSelection): { state: PresenceState; error: string; local: boolean } {
		const profile = this.configValue.presence;
		if (profile.enabled && profile.clientId && !isValidClientId(profile.clientId)) {
			return { state: "error", error: "invalid Discord application id", local };
		}
		if (local) return { state: this.presence.state, error: this.presence.error ?? "", local: true };
		if (!profile.enabled || !isValidClientId(profile.clientId)) return { state: "off", error: "", local: false };
		const ownerPid = presenceOwnerPid();
		const owner = ownerPid === undefined ? undefined : processes.find((entry) => entry.pid === ownerPid);
		return { state: owner?.presence ?? "off", error: owner?.presenceError ?? "", local: false };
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
		const ctx = this.deps.facts.context();
		const totals = ctx ? this.sessionTotals(ctx) : undefined;
		this.publishSelfProcess(totals);
		await this.syncPresence(true, undefined, totals);
		await this.syncWidget({ totals }).catch(this.deps.reportError);
	}

	config = (): FlexConfig => this.configValue;
	effectivePresence = (): { state: PresenceState; error: string; local: boolean } =>
		this.effectivePresenceFor({ ...this.selection(), local: this.lock.owned() });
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

	private liveContext(ctx: ExtensionContext, stats: UsageStats, totals: UsageTotals, processes: number): VariableContext {
		const contextUsage = ctx.getContextUsage();
		const snapshot = this.deps.facts.snapshot();
		return {
			stats,
			model: snapshot.model?.id ?? this.self?.model,
			provider: snapshot.provider || snapshot.model?.provider || this.self?.provider,
			project: projectLabel(snapshot.cwd),
			cwd: snapshot.cwd,
			sessionName: snapshot.sessionName,
			sessionId: snapshot.sessionId,
			session: totals,
			context: contextUsage ? { tokens: contextUsage.tokens, percent: contextUsage.percent, window: contextUsage.contextWindow } : undefined,
			thinking: snapshot.thinking,
			gitBranch: this.branchFor(snapshot.cwd),
			processes,
			startedAt: snapshot.startedAt,
		};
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
		const totals = sessionTotals ?? this.sessionTotals(ctx);
		return this.liveContext(ctx, statsValue, totals, processes);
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
			if (cached && sameSessionRevision(cached, file)) return cached;
			// Always parse changed child files from the beginning so an in-place rewrite cannot poison
			// an incremental cursor, and retain last-good totals on a transient read/parse failure.
			const { parsed: session } = await parseSessionFile(file);
			if (activation !== this.childActivation) return undefined;
			if (!session) {
				this.childRetry.add(sessionId);
				return cached;
			}
			const totals = emptyTotals();
			for (const bucket of Object.values(session.days)) addTotals(totals, bucket);
			const next: CachedChildSession = { ...revisionFields(file), totals };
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

	private transcriptSource(ctx: ExtensionContext): TranscriptSource {
		const manager = ctx.sessionManager as TranscriptManager;
		const sessionId = manager.getSessionId();
		const header = typeof manager.getHeader === "function" ? manager.getHeader() : undefined;
		const headerKey = headerKeyOf(header);
		const count = typeof manager.getEntryCount === "function" ? manager.getEntryCount() : undefined;
		if (count !== undefined && typeof manager.getLeafEntry === "function") {
			return {
				mode: "count",
				manager,
				sessionId,
				header,
				headerKey,
				count,
				leafId: typeof manager.getLeafId === "function" ? manager.getLeafId() : undefined,
				leafEntry: manager.getLeafEntry(),
			};
		}
		return { mode: "entries", manager, sessionId, header, headerKey, entries: manager.getEntries() };
	}

	private transcriptTotalsFor(ctx: ExtensionContext, source = this.transcriptSource(ctx)): UsageTotals {
		const cached = this.transcriptCache;
		if (cached && sameTranscriptSource(cached.source, source)) return cached.totals;
		const entries = source.mode === "entries" ? source.entries : source.manager.getEntries();
		const totals = transcriptTotals(entries, source.header);
		const stored: TranscriptSource = source.mode === "entries" ? { ...source, entries: source.entries.slice() } : source;
		this.transcriptCache = { source: stored, totals };
		return totals;
	}

	private sessionTotals(ctx: ExtensionContext, source?: TranscriptSource): UsageTotals {
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const totals = { ...this.transcriptTotalsFor(ctx, source) };
		const children = this.sessionChildren.get(sessionId)?.totals;
		if (children) addTotals(totals, children);
		if (!this.stopped) this.scheduleChildRefresh(sessionId);
		return totals;
	}

	/** Reconcile caller-held totals with the live transcript source and child cache without rescanning when current. */
	private resolveSessionTotals(ctx: ExtensionContext, knownTotals?: UsageTotals, currentSource = this.transcriptSource(ctx)): { totals: UsageTotals; source?: TranscriptSource } {
		const sessionId = ctx.sessionManager.getSessionId();
		const cached = this.transcriptCache;
		if (cached && sameTranscriptSource(cached.source, currentSource)) {
			const totals = { ...cached.totals };
			const children = this.sessionChildren.get(sessionId)?.totals;
			if (children) addTotals(totals, children);
			if (!this.stopped) this.scheduleChildRefresh(sessionId);
			return {
				totals: knownTotals && sameUsageTotals(knownTotals, totals) ? knownTotals : totals,
				source: cached.source,
			};
		}
		const totals = this.sessionTotals(ctx, currentSource);
		return { totals, source: this.transcriptCache?.source };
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
		this.presenceRun = undefined;
		this.lastTargetPid = undefined;
		this.lastSwitchedAt = 0;
		clearTimeout(this.switchTimer);
		this.switchTimer = undefined;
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
		clearTimeout(this.switchTimer);
		this.switchTimer = undefined;
		clearTimeout(this.updateTimer);
		this.updateTimer = undefined;
		clearTimeout(this.childRetryTimer);
		this.childRetryTimer = undefined;
		clearTimeout(this.widgetRetryTimer);
		this.widgetRetryTimer = undefined;
	}

	private async tick(push: boolean, refreshWidget?: boolean): Promise<void> {
		this.reloadConfig();
		const processes = this.configValue.widget.enabled ? this.activeProcesses() : undefined;
		await this.syncPresence(push);
		await this.syncWidget(refreshWidget === false ? { refresh: false, processes } : { processes });
	}

	private presenceSwitchMs(): number {
		return this.configValue.presence.sessionSwitchIntervalSec * 1000;
	}

	private armSwitchTimer(rosterCount: number, now = Date.now()): void {
		clearTimeout(this.switchTimer);
		this.switchTimer = undefined;
		if (this.stopped || this.presence.state === "connecting" || rosterCount <= 1 || this.lastTargetPid === undefined || !this.lock.owned()) return;
		const profile = this.configValue.presence;
		if (!profile.enabled || !isValidClientId(profile.clientId)) return;
		const at = Math.max(this.lastSwitchedAt + this.presenceSwitchMs(), this.presence.nextSendAt, now);
		this.switchTimer = setTimeout(() => {
			this.switchTimer = undefined;
			if (this.presence.state === "connecting") return;
			void this.syncPresence(false);
		}, at - now).unref();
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
			// Poll faster than the card refresh so ownership handoff is noticed promptly.
			setInterval(() => run(false, false), 5000).unref(),
			setInterval(() => this.publishSelfProcess(), 15_000).unref(),
		);
		this.armSwitchTimer(this.activeProcesses().length);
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
		const previousPresence = this.configValue.presence;
		const profileChanged = presenceProfileKey(previousPresence) !== presenceProfileKey(snapshot.config.presence);
		const intervalChanged = snapshot.config.presence.updateIntervalSec !== previousPresence.updateIntervalSec
			|| snapshot.config.presence.sessionSwitchIntervalSec !== previousPresence.sessionSwitchIntervalSec;
		Object.assign(this, { configValue: snapshot.config, configStamp: snapshot.stamp });
		this.selectionCache = undefined;
		this.snapshotRevision++;
		this.deps.clearError();
		const interactive = this.deps.facts.snapshot().interactive;
		if (intervalChanged && interactive) this.startTimers();
		if (profileChanged && interactive) {
			const profile = this.configValue.presence;
			if (!profile.enabled || !isValidClientId(profile.clientId)) this.stopPresence();
			else void this.syncPresence(true, undefined, undefined, true);
		}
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
		this.transcriptCache = undefined;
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
			const now = Date.now();
			const contextUsage = ctx.getContextUsage();
			const base = {
				pid: process.pid,
				sessionId: snapshot.sessionId,
				sessionName: snapshot.sessionName,
				model: snapshot.model?.id ?? "",
				provider: snapshot.model?.provider ?? "",
				project: projectLabel(snapshot.cwd),
				cwd: snapshot.cwd,
				branch: this.branchFor(snapshot.cwd),
				thinking: snapshot.thinking,
				contextPercent: contextUsage?.percent ?? null,
				contextTokens: contextUsage?.tokens ?? null,
				...(contextUsage ? { contextWindow: contextUsage.contextWindow } : {}),
				streaming: snapshot.working,
				lastActivity: snapshot.lastActivity,
				startedAt: snapshot.startedAt,
				presence: this.presence.state,
				presenceError: this.presence.error ?? "",
				widget: {
					running: Boolean(this.widgetServer && !this.widgetServer.closed()),
					...(this.widgetError ? { error: this.widgetError } : {}),
					...(this.widgetSnapshotAt ? { snapshotAt: this.widgetSnapshotAt } : {}),
					port: this.configValue.widget.port,
				},
			};
			const baseSignature = JSON.stringify(base);
			const sessionId = ctx.sessionManager.getSessionId();
			let source: TranscriptSource | undefined;
			if (totals === undefined) {
				const published = this.publishedSelf;
				if (published && now - published.at < 10_000 && published.baseSignature === baseSignature) {
					source = this.transcriptSource(ctx);
					if (sameTranscriptSource(published.transcriptSource, source)
						&& sameUsageTotals(published.childTotals, this.sessionChildren.get(sessionId)?.totals)) {
						this.scheduleChildRefresh(sessionId);
						if (this.self) this.self = { ...this.self, updatedAt: now };
						return;
					}
				}
			}
			const current = this.resolveSessionTotals(ctx, totals, source);
			const sessionTotals = current.totals;
			const info: ProcessInfo = {
				...base,
				sessionTokens: sessionTotals.total,
				sessionCost: sessionTotals.cost,
				sessionCache: {
					input: sessionTotals.input,
					cacheRead: sessionTotals.cacheRead,
					cacheWrite: sessionTotals.cacheWrite,
				},
				updatedAt: now,
			};
			const signature = JSON.stringify({ ...info, updatedAt: 0 });
			if (this.selfSignature !== signature) {
				this.selfSignature = signature;
				this.snapshotRevision++;
			}
			this.self = info;
			const childTotals = this.sessionChildren.get(sessionId)?.totals;
			if (this.publishedSelf?.signature === signature && now - this.publishedSelf.at < 10_000) {
				this.publishedSelf = {
					...this.publishedSelf,
					...(current.source ? { transcriptSource: current.source } : {}),
					...(childTotals ? { childTotals } : {}),
				};
				return;
			}
			publish(info);
			this.publishedSelf = {
				signature,
				baseSignature,
				at: now,
				...(current.source ? { transcriptSource: current.source } : {}),
				...(childTotals ? { childTotals } : {}),
			};
		} catch (error) {
			this.deps.reportError(error);
		}
	}

	private planPresence(processes: ProcessInfo[], now: number, keepCurrent: boolean): PresencePlan {
		const sorted = [...processes].sort((left, right) => left.pid - right.pid);
		const count = sorted.length;
		const last = this.lastTargetPid;
		if (count === 0) return { count, changed: false, slotDue: false };
		const initial = last === undefined;
		const current = initial ? undefined : sorted.find((entry) => entry.pid === last);
		const rotationDue = !initial && count > 1 && !keepCurrent && now >= this.lastSwitchedAt + this.presenceSwitchMs();
		let target: ProcessInfo | undefined;
		if (last === undefined) target = sorted.find((entry) => entry.pid === process.pid) ?? sorted[0];
		else if (rotationDue) target = sorted.find((entry) => entry.pid > last) ?? sorted[0];
		else target = current ?? sorted.find((entry) => entry.pid > last) ?? sorted[0];
		if (!target) return { count, changed: false, slotDue: false };
		const changed = initial || target.pid !== last;
		const slotDue = rotationDue && current !== undefined;
		return { count, target, changed, slotDue };
	}

	syncPresence(push: boolean, processes?: ProcessInfo[], totals?: UsageTotals, keepCurrent = false): Promise<void> {
		if (this.presenceRun) return this.presenceRun;
		const epoch = this.presenceEpoch;
		const run = this.presenceCycle(push, processes, totals, keepCurrent)
			.catch((error) => {
				if (!this.stopped && epoch === this.presenceEpoch) this.deps.reportError(error);
			})
			.finally(() => {
				if (this.presenceRun === run) this.presenceRun = undefined;
			});
		this.presenceRun = run;
		return run;
	}

	private async presenceCycle(push: boolean, processes?: ProcessInfo[], knownTotals?: UsageTotals, keepCurrent = false): Promise<void> {
		const ctx = this.deps.facts.context();
		if (this.stopped || !this.deps.facts.snapshot().interactive || !ctx) return;
		const profile = this.configValue.presence;
		if (!profile.enabled || !isValidClientId(profile.clientId)) {
			if (this.lastTargetPid !== undefined || this.presence.state !== "off" || this.switchTimer !== undefined || this.lock.owned()) {
				this.stopPresence();
			}
			return;
		}
		if (!this.lock.claim()) {
			if (this.lastTargetPid !== undefined || this.presence.state !== "off" || this.switchTimer !== undefined) this.stopPresence();
			return;
		}
		const now = Date.now();
		const plan = this.planPresence(processes ?? this.activeProcesses(), now, keepCurrent);
		if (!plan.target) return this.armSwitchTimer(plan.count, now);
		if (!push && !plan.changed) return this.armSwitchTimer(plan.count, now);
		if (plan.slotDue && this.presence.nextSendAt > now) return this.armSwitchTimer(plan.count, now);
		const epoch = this.presenceEpoch;
		const session = this.deps.facts.identity();
		const stats = await this.store.getSummary(120_000);
		if (this.isStopped() || epoch !== this.presenceEpoch || !this.deps.facts.isCurrent(session)) return;
		const currentProfile = this.configValue.presence;
		if (!this.lock.owned()) return this.stopPresence();
		const after = Date.now();
		const fresh = this.planPresence(processes ?? this.activeProcesses(), after, keepCurrent);
		if (!fresh.target) return this.armSwitchTimer(fresh.count, after);
		if (!push && !fresh.changed) return this.armSwitchTimer(fresh.count, after);
		if (fresh.slotDue && this.presence.nextSendAt > after) return this.armSwitchTimer(fresh.count, after);
		const target = fresh.target;
		let localTotals: UsageTotals | undefined;
		let context: VariableContext;
		if (target.pid === process.pid) {
			const totals = knownTotals ?? this.sessionTotals(ctx);
			localTotals = this.resolveSessionTotals(ctx, totals).totals;
			context = this.liveContext(ctx, stats, localTotals, fresh.count);
			context.sessionCacheHit = true;
		} else {
			context = processVariableContext(target, stats, fresh.count);
		}
		const vars = buildVariables(context);
		if (this.presence.clientId !== currentProfile.clientId || this.presence.state === "off") {
			this.presence.start(currentProfile.clientId);
		}
		this.presence.setActivity(buildActivity(currentProfile, vars, target.startedAt));
		const switched = this.lastTargetPid !== target.pid;
		this.lastTargetPid = target.pid;
		if (switched) this.lastSwitchedAt = Date.now();
		this.armSwitchTimer(fresh.count);
		if (target.pid === process.pid) this.publishSelfProcess(localTotals);
		else this.publishSelfProcess();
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

	private async reconcileWidget(options: { refresh?: boolean; processes?: ProcessInfo[]; totals?: UsageTotals } = {}): Promise<void> {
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
				this.publishSelfProcess(options.totals);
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
		const fresh = await this.variableContext(ctx, processes.length, 120_000, undefined, true, options.totals);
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
		const current = this.resolveSessionTotals(ctx, options.totals);
		fresh.session = current.totals;
		server.setSnapshot(buildWidgetPayload(fresh));
		this.widgetSnapshotAt = Date.now();
		this.publishSelfProcess(current.totals);
	}

	async syncWidget(options: { refresh?: boolean; processes?: ProcessInfo[]; totals?: UsageTotals } = {}): Promise<void> {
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
		const previousPresence = this.configValue.presence;
		const committed = await updateFlexConfig(update);
		if (this.stopped) return committed;
		const adopted = this.adoptConfig(committed);
		if (!sync || !this.deps.facts.snapshot().interactive) return adopted;
		if (presenceProfileKey(previousPresence) !== presenceProfileKey(adopted.presence)) {
			const profile = adopted.presence;
			if (!profile.enabled || !isValidClientId(profile.clientId)) this.stopPresence();
			else await this.syncPresence(true, undefined, undefined, true);
		}
		await this.syncWidget().catch(this.deps.reportError);
		return adopted;
	}

	private setEnabled = (section: "presence" | "widget", enabled: boolean): Promise<void> =>
		this.commitConfig((current) => ({ ...current, [section]: { ...current[section], enabled } })).then(() => {});

	setPresenceEnabled = (enabled: boolean): Promise<void> => this.setEnabled("presence", enabled);
	setWidgetEnabled = (enabled: boolean): Promise<void> => this.setEnabled("widget", enabled);
	rotateWidgetKey = (): Promise<void> => this.commitConfig((current) => ({ ...current, widget: { ...current.widget, key: generateWidgetKey() } })).then(() => {});

	async reconnectPresence(): Promise<void> {
		if (this.stopped || !this.lock.owned()) return;
		this.presenceEpoch++;
		this.presenceRun = undefined;
		clearTimeout(this.switchTimer);
		this.switchTimer = undefined;
		this.presence.stop();
		if (this.lastTargetPid !== undefined) this.lastSwitchedAt = Date.now();
		await this.syncPresence(true, undefined, undefined, true);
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
		if (localContext) localContext.sessionCacheHit = true;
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
			effectivePresence: this.effectivePresenceFor({ ...selection, local: this.lock.owned() }),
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
