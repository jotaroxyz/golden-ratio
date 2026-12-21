import { existsSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openBrowser } from "../web.ts";
import { clockTime } from "../format.ts";
import { configPath, hostSessionsDir, subagentSessionsDir, usageCachePath } from "../paths.ts";
import type { SessionFacts } from "../session-facts.ts";
import { isRecord } from "../util.ts";
import { buildPanelState, type PanelState } from "./panel-state.ts";
import { loadConfigSnapshot, sanitizeConfig, saveConfig, withGeneratedWidgetKey, isValidClientId, type FlexConfig } from "./config.ts";
import { createPresenceLock, listProcesses, presenceLockPath, publish, removeProcess, selectProcess, type PresenceState, type ProcessInfo } from "./processes.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import { gitBranch } from "./runtime.ts";
import { transcriptTotals, type UsageTotals } from "../session.ts";
import { createUsageStore, type UsageStore } from "./usage.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, type VariableContext } from "./variables.ts";
import { buildWidgetPayload, widgetLocalUrl, startWidgetServer, type WidgetServer } from "./widget.ts";
import { startPanel, type Panel } from "./web/server.ts";

type PanelResponse = { ok: boolean; error?: string; key?: string };

const contains = (directory: string, path: string): boolean =>
	!relative(directory, path).startsWith("..") && !isAbsolute(relative(directory, path));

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
	private totalsCache?: { manager: unknown; key: string; count: number; totals: UsageTotals };
	private timers: NodeJS.Timeout[] = [];
	private updateTimer?: NodeJS.Timeout;
	private widgetServer?: WidgetServer;
	private widgetError = "";
	private reportedWidgetError = "";
	private reportedPresenceError = "";
	private widgetSnapshotAt = 0;
	private widgetGeneration = 0;
	private panelValue?: Panel;

	constructor(private readonly deps: FlexCoordinatorDeps) {
		this.store = createUsageStore({ dirs: () => this.scannedDirs(), cachePath: usageCachePath() });
		this.presence = new DiscordPresence(() => this.presenceChanged());
		const { facts } = deps;
		this.offs.push(
			facts.on("session_start", () => this.beginSession()),
			facts.on("input", ({ source }) => void (source !== "extension" && facts.snapshot().interactive && this.publishSelfProcess())),
			facts.on("before_agent_start", ({ messageType }) => void (messageType === "user" && this.touch(400))),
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

	config = (): FlexConfig => this.configValue;
	presencePublicState = (): PresenceState => this.presence.state;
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
		if (count !== undefined && cached?.manager === manager && cached.key === key && cached.count === count) return cached.totals;
		const totals = transcriptTotals(manager.getEntries());
		if (count !== undefined) this.totalsCache = { manager, key, count, totals };
		return totals;
	}

	selection(): FlexSelection {
		const processes = this.activeProcesses();
		const chosen = selectProcess(processes, this.configValue.source);
		return { processes, chosen, local: !chosen || chosen.pid === process.pid };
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

	clearTimers(): void {
		for (const timer of this.timers.splice(0)) clearInterval(timer);
		clearTimeout(this.updateTimer);
		this.updateTimer = undefined;
	}

	private async tick(push: boolean, refreshWidget?: boolean): Promise<void> {
		this.reloadConfig();
		await this.syncPresence(push);
		await this.syncWidget(refreshWidget === false ? { refresh: false } : undefined);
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
		this.widgetStop();
		this.panelValue?.close();
		this.panelValue = undefined;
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
				presence: this.presence.state,
				presenceError: this.presence.error ?? "",
			};
			publish(this.self);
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

	async syncPresence(push: boolean): Promise<void> {
		const ctx = this.deps.facts.context();
		if (this.stopped || !this.deps.facts.snapshot().interactive || !ctx) return;
		const config = this.configValue;
		if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) return this.stopPresence();
		const processes = this.activeProcesses();
		// Another process owns presence; a previous owner must stop pushing.
		if (selectProcess(processes, config.source)?.pid !== process.pid || !this.lock.claim()) return this.stopPresence();
		if (this.presence.state === "off" || push) await this.pushActivity(ctx, processes.length, ++this.presenceEpoch, this.deps.facts.identity());
	}

	async syncWidget(options: { refresh?: boolean } = {}): Promise<void> {
		const ctx = this.deps.facts.context();
		const session = this.deps.facts.identity();
		if (this.stopped || !this.deps.facts.snapshot().interactive || !ctx) return;
		const widget = this.configValue.widget;
		if (!widget.enabled) return this.widgetStop();
		if (!widget.key) return await this.applyConfig(withGeneratedWidgetKey(this.configValue));
		const processes = this.activeProcesses();
		const chosen = selectProcess(processes, this.configValue.source);
		if (chosen && chosen.pid !== process.pid) return this.widgetStop();
		let needsSnapshot = options.refresh !== false;
		const existing = this.widgetServer;
		if (existing && !existing.closed() && existing.port === widget.port && existing.key === widget.key) {
			this.widgetError = this.reportedWidgetError = "";
		} else {
			this.widgetStop();
			const generation = ++this.widgetGeneration;
			try {
				const server = await startWidgetServer({
					port: widget.port,
					key: widget.key,
					onError: (error) => this.reportWidgetError(generation, error) && this.widgetStop(),
				});
				if (generation === this.widgetGeneration) {
					this.widgetServer = server;
					this.widgetError = this.reportedWidgetError = "";
					needsSnapshot = true;
				} else server.close();
			} catch (error) {
				this.reportWidgetError(generation, error);
			}
			if (!this.widgetServer) return;
		}
		if (!needsSnapshot) return;
		const fresh = await this.variableContext(ctx, processes.length, 120_000, undefined, true);
		const latest = this.configValue.widget;
		if (this.isStopped() || !this.deps.facts.isCurrent(session) || !latest.enabled || latest.port !== widget.port || latest.key !== widget.key) return;
		this.widgetServer?.setSnapshot(buildWidgetPayload(fresh));
		this.widgetSnapshotAt = Date.now();
	}

	async applyConfig(next: FlexConfig): Promise<void> {
		await saveConfig(next.widget.enabled && !next.widget.key ? withGeneratedWidgetKey(next) : next);
		// Pair the snapshot with its own stamp; another writer between the two cannot stale-cache us.
		const loaded = loadConfigSnapshot();
		this.configValue = loaded.config;
		this.configStamp = loaded.stamp;
		this.deps.clearError();
		if (!this.stopped && this.deps.facts.snapshot().interactive) this.startTimers();
		this.publishSelfProcess();
		if (this.stopped || !this.deps.facts.snapshot().interactive) return;
		await this.syncPresence(true);
		await this.syncWidget().catch(this.deps.reportError);
	}

	private setEnabled = (section: "presence" | "widget", enabled: boolean): Promise<void> =>
		this.applyConfig(sanitizeConfig({ ...this.configValue, [section]: { ...this.configValue[section], enabled } }, this.configValue));

	setPresenceEnabled = (enabled: boolean): Promise<void> => this.setEnabled("presence", enabled);
	setWidgetEnabled = (enabled: boolean): Promise<void> => this.setEnabled("widget", enabled);
	rotateWidgetKey = (): Promise<void> => this.applyConfig(withGeneratedWidgetKey(this.configValue));

	async reconnectPresence(): Promise<void> {
		this.stopPresence();
		await this.syncPresence(true);
	}

	async openPanel(ctx: ExtensionCommandContext): Promise<void> {
		this.warmUsage();
		let panel = this.panelValue;
		if (!panel || panel.closed()) {
			this.panelValue = panel = await startPanel({
				state: () => this.panelState(),
				save: (body) => this.panelSave(body),
				source: (body) => this.panelSource(body),
				widget: (body) => this.panelWidget(body),
				reconnect: () => void this.reconnectPresence().catch(this.deps.reportError),
			});
		}
		if (panel.closed()) return;
		const url = panel.url;
		ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
	}

	async panelState(): Promise<PanelState> {
		this.reloadConfig();
		const stats = await this.store.get();
		const ctx = this.deps.facts.context();
		const { processes, chosen, local } = this.selection();
		const localContext = local && ctx ? await this.variableContext(ctx, processes.length, 5000, stats).catch(() => undefined) : undefined;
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
		this.reloadConfig();
		const config = this.configValue;
		const patch = isRecord(body) ? body : {};
		const merge = (key: "presence" | "widget") => isRecord(patch[key]) ? { ...config[key], ...patch[key] } : config[key];
		await this.applyConfig(sanitizeConfig({
			...config,
			presence: merge("presence"),
			widget: merge("widget"),
			usage: patch.usage ?? config.usage,
		}, config));
		return { ok: true };
	}

	async panelSource(body: unknown): Promise<PanelResponse> {
		this.reloadConfig();
		const config = this.configValue;
		await this.applyConfig(sanitizeConfig({ ...config, source: isRecord(body) ? body.source : undefined }, config));
		return { ok: true };
	}

	async panelWidget(body: unknown): Promise<PanelResponse> {
		this.reloadConfig();
		if (!isRecord(body) || body.action !== "regenerate") return { ok: false, error: "unknown action" };
		await this.applyConfig(withGeneratedWidgetKey(this.configValue));
		return { ok: true, key: this.configValue.widget.key };
	}
}
