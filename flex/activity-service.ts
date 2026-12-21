import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openBrowser } from "../web.ts";
import { clockTime } from "../format.ts";
import { configPath, hostSessionsDir, subagentSessionsDir, usageCachePath } from "../paths.ts";
import type { SessionFacts } from "../session-facts.ts";
import { isRecord } from "../util.ts";
import { buildPanelState, type PanelState } from "./panel-state.ts";
import { applyConfigPatch, generateWidgetKey, isValidClientId, loadConfigSnapshot, sanitizeConfig, updateFlexConfig, type FlexConfig } from "./config.ts";
import { createPresenceLock, listProcesses, presenceLockPath, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo } from "./processes.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { gitBranch } from "./runtime.ts";
import { addTotals, emptyTotals, sessionHeader, transcriptTotals, type UsageTotals } from "../session.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import { parseSessionBuffer } from "./usage-parser.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, type VariableContext } from "./variables.ts";
import { buildWidgetPayload, widgetLocalUrl, startWidgetServer, type WidgetServer } from "./widget.ts";
import { startPanel, type Panel } from "./web/server.ts";

type PanelResponse = { ok: boolean; error?: string; key?: string };

const contains = (directory: string, path: string): boolean =>
	!relative(directory, path).startsWith("..") && !isAbsolute(relative(directory, path));

type CachedChildSession = { size: number; mtimeMs: number; parent?: string; totals?: UsageTotals };

function sessionParentOf(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(16 * 1024);
		const count = readSync(fd, buffer, 0, buffer.length, 0);
		for (const line of buffer.subarray(0, count).toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				return sessionHeader(JSON.parse(line) as unknown)?.parentSession;
			} catch {
				return undefined;
			}
		}
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) try { closeSync(fd); } catch {}
	}
	return undefined;
}

function listChildSessionFiles(root: string): string[] {
	const files: string[] = [];
	const walk = (directory: string): void => {
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = resolve(directory, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
		}
	};
	walk(root);
	return files.sort((a, b) => a.localeCompare(b));
}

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
	private pendingTotals?: UsageTotals;
	private totalsCache?: { manager: unknown; key: string; count: number; parentFile?: string; children: string; childrenAt: number; totals: UsageTotals };
	private readonly childSessionCache = new Map<string, CachedChildSession>();
	private branchCache?: { cwd: string; branch: string; at: number };
	private publishedSelf?: { signature: string; at: number };
	private selectionCache?: FlexSelection;
	private timers: NodeJS.Timeout[] = [];
	private updateTimer?: NodeJS.Timeout;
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
			facts.on("agent_settled", () => this.touch(500)),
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
		if (local) return { state: this.presence.state, error: this.presence.error ?? "", local: true };
		const profile = this.configValue.presence;
		if (!profile.enabled || !isValidClientId(profile.clientId)) return { state: "off", error: "", local: false };
		return { state: chosen?.presence ?? "off", error: chosen?.presenceError ?? "", local: false };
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
	invalidateUsage = (): void => this.store.invalidate();
	usageStats = (): Promise<UsageStats> => this.store.get();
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
			context: contextUsage ? { tokens: contextUsage.tokens, percent: contextUsage.percent, window: contextUsage.contextWindow } : undefined,
			thinking: info?.thinking || snapshot.thinking,
			gitBranch: info?.branch ?? this.branchFor(snapshot.cwd),
			processes,
			startedAt: snapshot.startedAt,
		};
	}

	private childTotals(parentFile: string | undefined): { totals: UsageTotals; revision: string } {
		const totals = emptyTotals();
		if (!parentFile) return { totals, revision: "" };
		const parent = resolve(parentFile);
		const root = subagentSessionsDir();
		if (!existsSync(root)) return { totals, revision: "" };
		const seen = new Set<string>();
		for (const path of listChildSessionFiles(root)) {
			seen.add(path);
			let info;
			try {
				info = statSync(path);
			} catch {
				continue;
			}
			const entry = this.childSessionCache.get(path);
			if (entry && entry.size === info.size && entry.mtimeMs === info.mtimeMs) continue;
			const parentSession = sessionParentOf(path);
			let childTotals: UsageTotals | undefined;
			if (parentSession) {
				try {
					const parsed = parseSessionBuffer(readFileSync(path));
					childTotals = emptyTotals();
					for (const bucket of Object.values(parsed.days)) addTotals(childTotals, bucket);
				} catch {}
			}
			this.childSessionCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, ...(parentSession ? { parent: parentSession } : {}), ...(childTotals ? { totals: childTotals } : {}) });
		}
		for (const path of this.childSessionCache.keys()) if (!seen.has(path)) this.childSessionCache.delete(path);
		const included = new Set<string>([parent]);
		const revisions: string[] = [];
		let added = true;
		while (added) {
			added = false;
			for (const [path, entry] of this.childSessionCache) {
				if (included.has(path) || !entry.parent || !entry.totals || !included.has(resolve(entry.parent))) continue;
				included.add(path);
				addTotals(totals, entry.totals);
				revisions.push(`${path}:${entry.size}:${entry.mtimeMs}`);
				added = true;
			}
		}
		return { totals, revision: revisions.join("|") };
	}

	private sessionTotals(ctx: ExtensionContext): UsageTotals {
		const manager = ctx.sessionManager as ExtensionContext["sessionManager"] & Partial<{ getEntryCount: () => number; getSessionFile: () => string | undefined }>;
		const identity = this.deps.facts.identity();
		const key = `${identity.key}:${identity.generation}`;
		const count = typeof manager.getEntryCount === "function" ? manager.getEntryCount() : undefined;
		const parentFile = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : this.deps.facts.snapshot().sessionFile;
		const cached = this.totalsCache;
		const now = Date.now();
		if (count !== undefined && cached?.manager === manager && cached.key === key && cached.count === count
			&& cached.parentFile === parentFile && now - cached.childrenAt < 5000) return cached.totals;
		const children = this.childTotals(parentFile);
		if (count !== undefined && cached?.manager === manager && cached.key === key && cached.count === count
			&& cached.parentFile === parentFile && cached.children === children.revision) {
			cached.childrenAt = now;
			return cached.totals;
		}
		const totals = transcriptTotals(manager.getEntries());
		addTotals(totals, children.totals);
		if (count !== undefined) this.totalsCache = { manager, key, count, parentFile, children: children.revision, childrenAt: now, totals };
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
		const snapshot = this.widgetSnapshotAt ? ` · snapshot ${clockTime(new Date(this.widgetSnapshotAt))}` : "";
		return !widget.enabled
			? "widget off"
			: this.widgetServer
				? `widget on · ${widgetLocalUrl(widget.port, widget.key)}${snapshot}`
				: `widget error (${this.widgetError || "starting"})`;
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
		this.widgetServer?.close();
		Object.assign(this, { widgetServer: undefined, widgetSnapshotAt: 0 });
	}

	async sessionTreeChanged(ctx: ExtensionContext): Promise<void> {
		this.deps.facts.setContext(ctx);
		this.totalsCache = undefined;
		this.reloadConfig();
		await this.refreshRunState();
	}

	clearTimers(): void {
		for (const timer of this.timers.splice(0)) clearInterval(timer);
		clearTimeout(this.updateTimer);
		this.updateTimer = undefined;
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
		this.self = undefined;
		this.totalsCache = undefined;
		this.branchCache = undefined;
		this.publishedSelf = undefined;
		this.selectionCache = undefined;
		this.childSessionCache.clear();
		this.widgetStop();
		this.closePanel();
	}

	private beginSession(): void {
		this.teardown();
		this.widgetError = this.reportedWidgetError = "";
		this.stopped = false;
		this.reloadConfig();
		if (!this.deps.facts.snapshot().interactive) return;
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
			const sessionTotals = totals ?? this.pendingTotals ?? this.sessionTotals(ctx);
			const info: ProcessInfo = {
				pid: process.pid,
				sessionId: snapshot.sessionId,
				sessionName: snapshot.sessionName,
				model: snapshot.model?.id ?? "",
				provider: snapshot.model?.provider ?? "",
				project: basename(snapshot.cwd),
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
			};
			this.self = info;
			const signature = JSON.stringify({ ...info, updatedAt: 0 });
			if (this.publishedSelf?.signature === signature && info.updatedAt - this.publishedSelf.at < 10_000) return;
			publish(info);
			this.publishedSelf = { signature, at: info.updatedAt };
		} catch (error) {
			this.deps.reportError(error);
		}
	}

	private async pushActivity(ctx: ExtensionContext, processes: number, epoch: number, session: ReturnType<SessionFacts["identity"]>): Promise<void> {
		try {
			// Session fields are live; all-time/day totals can lag two minutes without anyone noticing,
			// and that turns the only expensive part (walking the session tree) into a rare scan.
			const totals = this.sessionTotals(ctx);
			const vars = buildVariables(await this.variableContext(ctx, processes, 120_000, undefined, true, totals));
			const profile = this.configValue.presence;
			if (this.stopped || epoch !== this.presenceEpoch || !this.deps.facts.isCurrent(session)
				|| !profile.enabled || !isValidClientId(profile.clientId)) return;
			this.pendingTotals = totals;
			if (this.presence.clientId !== profile.clientId || this.presence.state === "off") this.presence.start(profile.clientId);
			this.presence.setActivity(buildActivity(profile, vars, this.deps.facts.snapshot().startedAt));
			this.publishSelfProcess(totals);
		} catch (error) {
			this.deps.reportError(error);
		} finally {
			this.pendingTotals = undefined;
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

	private async reconcileWidget(options: { refresh?: boolean; processes?: ProcessInfo[] } = {}): Promise<void> {
		const ctx = this.deps.facts.context();
		const session = this.deps.facts.identity();
		if (this.stopped || !this.deps.facts.snapshot().interactive || !ctx) return;
		let widget = this.configValue.widget;
		if (!widget.enabled) return this.widgetStop();
		if (!widget.key) {
			await this.commitConfig((current) => current, false);
			widget = this.configValue.widget;
			if (!widget.enabled) return this.widgetStop();
		}
		const processes = options.processes ?? this.activeProcesses();
		const chosen = selectProcess(processes, this.configValue.source);
		if (chosen && chosen.pid !== process.pid) return this.widgetStop();
		let needsSnapshot = options.refresh !== false;
		let generation = this.widgetGeneration;
		const existing = this.widgetServer;
		if (existing && !existing.closed() && existing.port === widget.port && existing.key === widget.key) {
			this.widgetError = this.reportedWidgetError = "";
		} else {
			if (existing) this.widgetStop();
			generation = ++this.widgetGeneration;
			try {
				const server = await startWidgetServer({
					port: widget.port,
					key: widget.key,
					onError: (error) => {
						if (this.reportWidgetError(generation, error)) this.widgetStop();
					},
				});
				if (generation !== this.widgetGeneration) {
					server.close();
					return;
				}
				this.widgetServer = server;
				this.widgetError = this.reportedWidgetError = "";
				needsSnapshot = true;
			} catch (error) {
				this.reportWidgetError(generation, error);
				return;
			}
		}
		if (!needsSnapshot) return;
		const fresh = await this.variableContext(ctx, processes.length, 120_000, undefined, true);
		const latest = this.configValue.widget;
		const server = this.widgetServer;
		if (this.isStopped() || generation !== this.widgetGeneration || !this.deps.facts.isCurrent(session)
			|| !latest.enabled || latest.port !== widget.port || latest.key !== widget.key
			|| !server || server.closed() || server.port !== widget.port || server.key !== widget.key) return;
		server.setSnapshot(buildWidgetPayload(fresh));
		this.widgetSnapshotAt = Date.now();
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

	private adoptConfig(committed: FlexConfig): void {
		const snapshot = loadConfigSnapshot();
		this.configValue = JSON.stringify(snapshot.config) === JSON.stringify(committed) ? committed : snapshot.config;
		this.configStamp = snapshot.stamp;
		this.selectionCache = undefined;
		this.deps.clearError();
		if (!this.stopped && this.deps.facts.snapshot().interactive) this.startTimers();
		this.publishSelfProcess();
	}

	private async commitConfig(update: (current: FlexConfig) => FlexConfig, sync = true): Promise<FlexConfig> {
		const committed = await updateFlexConfig(update);
		this.adoptConfig(committed);
		if (!sync || this.stopped || !this.deps.facts.snapshot().interactive) return committed;
		await this.syncPresence(true);
		await this.syncWidget().catch(this.deps.reportError);
		return committed;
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
