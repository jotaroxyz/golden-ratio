import { existsSync } from "node:fs";
import { basename, join, relative, isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { configPath, dataDir } from "../config.ts";
import { contributeSettings } from "../settings.ts";
import { openBrowser } from "../web.ts";
import { generateWidgetKey, isValidClientId, loadConfigSnapshot, sanitizeConfig, saveConfig, type FlexConfig } from "./config.ts";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import { createPresenceLock } from "./lock.ts";
import { buildPanelState } from "./panel-state.ts";
import { buildActivity, DiscordPresence } from "./presence.ts";
import {
	listProcesses,
	publish,
	removeProcess,
	selectProcess,
	type PresenceState,
	type ProcessInfo,
} from "./processes.ts";
import { transcriptTotals } from "./totals.ts";
import { createUsageStore } from "./usage.ts";
import { buildWidgetPayload, startWidgetServer, widgetLocalUrl, type WidgetServer } from "./widget.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { buildVariables, type VariableContext } from "./variables.ts";
import { gitBranch } from "./runtime.ts";
import { isRecord } from "../util.ts";
import { usageText, showUsage } from "./view.ts";
import { startPanel, type Panel } from "./web/server.ts";

const SUBCOMMANDS = ["open", "panel", "web", "usage", "stats", "on", "off", "status", "reconnect", "refresh", "widget", "help"] as const;

const isInteractive = (ctx: ExtensionContext) => ctx.mode === "tui" || ctx.mode === "rpc";
const sessionsDir = () => join(getAgentDir(), "sessions");
const subagentSessionsDir = () => join(dataDir(), "subagents");
const statePath = (...parts: string[]) => join(getAgentDir(), "flex", ...parts);
const contains = (directory: string, path: string) => {
	const part = relative(directory, path);
	return part === "" || (!part.startsWith("..") && !isAbsolute(part));
};

export default function flex(pi: ExtensionAPI) {
	const lock = createPresenceLock(() => statePath("presence.pid"));
	let config: FlexConfig = sanitizeConfig(undefined);
	const scannedDirs = () => {
		// The active session may live outside the default tree (--session-dir); include it without re-walking the default tree.
		const current = activeCtx?.sessionManager.getSessionDir();
		const outside = current && !contains(sessionsDir(), current) && !contains(subagentSessionsDir(), current);
		return [
			sessionsDir(),
			...(existsSync(subagentSessionsDir()) ? [subagentSessionsDir()] : []),
			...(outside ? [current] : []),
			...config.usage.extraSessionDirs,
		];
	};
	const store = createUsageStore({
		dirs: scannedDirs,
		cachePath: statePath("usage-cache.json"),
	});
	let presence: DiscordPresence | undefined;
	let presenceEpoch = 0;
	let stopped = false;
	let panel: Panel | undefined;
	let startOfSession = Date.now();
	let activeCtx: ExtensionContext | undefined;
	let refreshTimer: NodeJS.Timeout | undefined;
	let selectionTimer: NodeJS.Timeout | undefined;
	let updateTimer: NodeJS.Timeout | undefined;
	let reportedPresenceError = "";
	/** False in print/JSON runs: those processes are throwaway (golden-ratio subagents included). */
	let interactive = false;
	let heartbeatTimer: NodeJS.Timeout | undefined;
	let lastActivity = 0;
	let self: ProcessInfo | undefined;
	let presenceState: PresenceState = "off";
	let presenceError = "";
	let widgetServer: WidgetServer | undefined;
	let widgetError = "";
	let reportedWidgetError = "";
	let widgetSnapshotAt = 0;

	const selfInfo = () => self;
	const activeProcesses = () => listProcesses(Date.now(), self);
	const publishSelfProcess = () => {
		const ctx = activeCtx;
		if (!interactive || stopped || !ctx) return;
		const totals = transcriptTotals(ctx.sessionManager.getEntries());
		self = {
			pid: process.pid, sessionId: ctx.sessionManager.getSessionId(),
			sessionName: ctx.sessionManager.getSessionName() ?? "", model: ctx.model?.id ?? "",
			provider: ctx.model?.provider ?? "", project: basename(ctx.cwd), cwd: ctx.cwd,
			branch: gitBranch(ctx.cwd), thinking: ctx.thinkingLevel ?? "",
			contextPercent: ctx.getContextUsage()?.percent ?? null,
			sessionTokens: totals.total, sessionCost: totals.cost, streaming: !ctx.isIdle(),
			lastActivity, startedAt: startOfSession, updatedAt: Date.now(), presence: presenceState, presenceError,
		};
		try { publish(self); } catch (error) { reportError(error); }
	};
	const setProcessPresence = (state: PresenceState, error: string) => {
		if (state === presenceState && error === presenceError) return;
		presenceState = state;
		presenceError = error;
		publishSelfProcess();
	};
	const reportError = (error: unknown) => {
		activeCtx?.ui.notify(`flex: ${error instanceof Error ? error.message : String(error)}`, "warning");
	};

	const getPresence = () =>
		(presence ??= new DiscordPresence(() => {
			setProcessPresence(presence?.state ?? "off", presence?.error ?? "");
			// The status callback only warns on a new error; reconnect attempts stay quiet.
			if (presence?.state === "connected") {
				reportedPresenceError = "";
				return;
			}
			const error = presence?.state === "error" ? presence.error : undefined;
			if (!error || error === reportedPresenceError) return;
			reportedPresenceError = error;
			activeCtx?.ui.notify(`discord presence: ${error}`, "warning");
		}));

	const variableContext = async (
		ctx: ExtensionContext,
		processes = activeProcesses().length,
		statsAgeMs = 5000,
		stats?: UsageStats,
		light = false,
	): Promise<VariableContext> => {
		const contextUsage = ctx.getContextUsage();
		const info = selfInfo();
		return {
			stats: stats ?? (light ? await store.getSummary(statsAgeMs) : await store.get(statsAgeMs)),
			model: info?.model || ctx.model?.id,
			provider: info?.provider || ctx.model?.provider,
			project: info?.project || basename(ctx.cwd),
			cwd: info?.cwd || ctx.cwd,
			sessionName: info?.sessionName,
			sessionId: info?.sessionId,
			session: transcriptTotals(ctx.sessionManager.getEntries()),
			context: contextUsage
				? { tokens: contextUsage.tokens, percent: contextUsage.percent, window: contextUsage.contextWindow }
				: undefined,
			thinking: info?.thinking || ctx.thinkingLevel,
			gitBranch: info?.branch ?? gitBranch(ctx.cwd),
			processes,
			startedAt: startOfSession,
		};
	};

	const stopPresence = () => {
		presenceEpoch++;
		presence?.stop();
		setProcessPresence("off", "");
		lock.release();
	};

	const pushActivity = async (ctx: ExtensionContext, processes: number, epoch: number): Promise<void> => {
		try {
			// Session fields are live; all-time/day totals can lag two minutes without anyone noticing,
			// and that turns the only expensive part (walking the session tree) into a rare scan.
			const vars = buildVariables(await variableContext(ctx, processes, 120_000, undefined, true));
			const profile = config.presence;
			if (stopped || epoch !== presenceEpoch || activeCtx !== ctx || !profile.enabled || !isValidClientId(profile.clientId)) return;
			const client = getPresence();
			if (client.clientId !== profile.clientId || client.state === "off") client.start(profile.clientId);
			client.setActivity(buildActivity(profile, vars, startOfSession));
			publishSelfProcess();
		} catch (error) {
			activeCtx?.ui.notify(`flex: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	};

	const syncPresence = async (push: boolean): Promise<void> => {
		const ctx = activeCtx;
		if (stopped || !interactive || !ctx) return;
		if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) {
			stopPresence();
			return;
		}
		const processes = activeProcesses();
		const chosen = selectProcess(processes, config.source);
		if (chosen?.pid !== process.pid) {
			stopPresence();
			return;
		}
		if (!lock.claim()) {
			// Another process owns presence; a previous owner must stop pushing.
			stopPresence();
			return;
		}
		if (!presence || presence.state === "off" || push) {
			const epoch = ++presenceEpoch;
			await pushActivity(ctx, processes.length, epoch);
		}
	};

	const schedulePresence = (delay = 600) => {
		clearTimeout(updateTimer);
		updateTimer = setTimeout(() => {
			void syncPresence(true).catch(reportError);
			void syncWidget().catch(reportError);
		}, delay);
		updateTimer.unref();
	};

	const intervalMs = () => Math.max(15, config.presence.updateIntervalSec) * 1000;

	const startRefreshTimer = () => {
		clearInterval(refreshTimer);
		refreshTimer = setInterval(() => {
			void (async () => {
				reloadConfig();
				await syncPresence(true);
				await syncWidget();
			})().catch(reportError);
		}, intervalMs());
		refreshTimer.unref();
	};

	let configStamp: string | undefined;
	const reloadConfig = (): void => {
		const snapshot = loadConfigSnapshot();
		if (snapshot.stamp === configStamp) return;
		if (stopped) return;
		const intervalChanged = snapshot.config.presence.updateIntervalSec !== config.presence.updateIntervalSec;
		config = snapshot.config;
		configStamp = snapshot.stamp;
		if (intervalChanged && interactive) startRefreshTimer();
	};

	const startTimers = () => {
		startRefreshTimer();
		clearInterval(selectionTimer);
		// Ownership is checked faster than the card refreshes so a window switch hands over quickly.
		selectionTimer = setInterval(() => {
			void (async () => {
				reloadConfig();
				await syncPresence(false);
				// Ownership is rechecked here; the snapshot itself only rebuilds on presence refresh.
				await syncWidget({ refresh: false });
			})().catch(reportError);
		}, 5000);
		selectionTimer.unref();
	};

	const applyConfig = async (next: FlexConfig): Promise<void> => {
		const normalized = next.widget.enabled && !next.widget.key
			? sanitizeConfig({ ...next, widget: { ...next.widget, key: generateWidgetKey() } }, next)
			: next;
		await saveConfig(normalized);
		// Pair the snapshot with its own stamp; another writer between the two cannot stale-cache us.
		({ config, stamp: configStamp } = loadConfigSnapshot());
		if (interactive) startRefreshTimer();
		publishSelfProcess();
		if (stopped || !interactive) return;
		await syncPresence(true);
		await syncWidget().catch(reportError);
	};

	const stopWidget = (): void => {
		widgetServer?.close();
		widgetServer = undefined;
		widgetSnapshotAt = 0;
	};

	const widgetStatusText = (): string => {
		const widget = config.widget;
		if (!widget.enabled) return "widget off";
		if (!widgetServer) return `widget error (${widgetError || "starting"})`;
		return `widget on · ${widgetLocalUrl(widget.port, widget.key)}${widgetSnapshotAt ? ` · snapshot ${clockTime(new Date(widgetSnapshotAt))}` : ""}`;
	};

	// The widget rides the presence refresh cadence: a loopback server in the
	// selected window serving the snapshot rebuilt by each refresh. Requests
	// never scan sessions, so they stay well inside the widget site's timeout.
	const syncWidget = async (options: { refresh?: boolean } = {}): Promise<void> => {
		const ctx = activeCtx;
		if (stopped || !interactive || !ctx) return;
		if (!config.widget.enabled) {
			stopWidget();
			widgetError = "";
			return;
		}
		if (!config.widget.key) {
			const next = sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config);
			await applyConfig(next);
			return;
		}
		const processes = activeProcesses();
		const chosen = selectProcess(processes, config.source);
		if (chosen && chosen.pid !== process.pid) {
			stopWidget();
			return;
		}
		let started = false;
		if (!widgetServer || widgetServer.closed() || widgetServer.port !== config.widget.port || widgetServer.key !== config.widget.key) {
			stopWidget();
			try {
				widgetServer = await startWidgetServer({ port: config.widget.port, key: config.widget.key });
				widgetError = "";
				reportedWidgetError = "";
				started = true;
			} catch (error) {
				widgetError = error instanceof Error ? error.message : String(error);
				if (widgetError !== reportedWidgetError) {
					reportedWidgetError = widgetError;
					reportError(new Error(`widget endpoint: ${widgetError}`));
				}
				return;
			}
		}
		if (options.refresh === false && !started) return;
		const fresh = await variableContext(ctx, processes.length, 120_000, undefined, true);
		widgetServer.setSnapshot(buildWidgetPayload(fresh));
		widgetSnapshotAt = Date.now();
	};

	const setWidgetEnabled = async (enabled: boolean): Promise<void> => {
		await applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, enabled } }, config));
	};

	const panelState = async () => {
		reloadConfig();
		const stats: UsageStats = await store.get();
		const ctx = activeCtx;
		const processes = activeProcesses();
		const chosen = selectProcess(processes, config.source);
		const local = !chosen || chosen.pid === process.pid;
		const localContext = local && ctx ? await variableContext(ctx, processes.length, 5000, stats).catch(() => undefined) : undefined;
		return buildPanelState({
			config,
			stats,
			processes,
			selected: chosen ?? selfInfo(),
			local,
			localContext,
			cwd: ctx?.cwd,
			presenceState: presence?.state ?? "off",
			presenceError: presence?.error,
			widgetStatus: { running: widgetServer !== undefined, error: widgetError || undefined, snapshotAt: widgetSnapshotAt || undefined },
			startOfSession,
			configPath: configPath(),
			cachePath: statePath("usage-cache.json"),
			sessionDirs: scannedDirs(),
		});
	};

	const panelSave = async (body: unknown) => {
		reloadConfig();
		const patch = isRecord(body) ? body : {};
		const presencePatch = isRecord(patch.presence) ? { ...config.presence, ...patch.presence } : config.presence;
		const widgetPatch = isRecord(patch.widget) ? { ...config.widget, ...patch.widget } : config.widget;
		const next = sanitizeConfig(
			{ source: config.source, presence: presencePatch, widget: widgetPatch, usage: patch.usage ?? config.usage },
			config,
		);
		await applyConfig(next);
		return { ok: true };
	};

	const panelSource = async (body: unknown) => {
		reloadConfig();
		const source = isRecord(body) ? body.source : undefined;
		await applyConfig(sanitizeConfig({ ...config, source }, config));
		return { ok: true };
	};

	const panelWidget = async (body: unknown) => {
		reloadConfig();
		const action = isRecord(body) ? body.action : undefined;
		if (action !== "regenerate") return { ok: false, error: "unknown action" };
		await applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config));
		return { ok: true, key: config.widget.key };
	};

	const openPanel = async (ctx: ExtensionCommandContext): Promise<void> => {
		void store.get().catch(() => {});
		if (panel?.closed()) panel = undefined;
		if (!panel) {
			panel = await startPanel({
				state: panelState,
				save: panelSave,
				source: panelSource,
				widget: panelWidget,
				reconnect: () => {
					stopPresence();
					void syncPresence(true).catch(reportError);
				},
			});
		}
		const url = panel.url;
		ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
	};

	const describeStatus = (stats: UsageStats): string => {
		const processes = activeProcesses();
		const chosen = selectProcess(processes, config.source);
		const local = chosen?.pid === process.pid;
		const state: PresenceState = local ? presence?.state ?? "off" : chosen?.presence ?? "off";
		const client = config.presence.clientId ? `app ${config.presence.clientId}` : "no app id";
		const windows = `${processes.length} pi ${processes.length === 1 ? "process" : "processes"}`;
		return `presence ${state} (${client}, every ${config.presence.updateIntervalSec}s) · source ${config.source} (${windows}) · usage ${compactTokens(stats.allTime.total)} tokens / ${formatCost(stats.allTime.cost)} · ${stats.sessions} sessions · scanned ${clockTime(new Date(stats.updatedAt))} · ${widgetStatusText()}`;
	};

	const command = {
		description: "Usage and Discord presence",
		entries: [
			{ label: "Usage and presence settings", args: "open" },
			{ label: "Usage totals", args: "usage" },
			{ label: "Enable Discord presence", args: "on" },
			{ label: "Disable Discord presence", args: "off" },
			{ label: "Presence status", args: "status" },
			{ label: "Reconnect Discord presence", args: "reconnect" },
				{ label: "Refresh usage", args: "refresh" },
			{ label: "Widget endpoint", args: "widget" },
			{ label: "Enable widget endpoint", args: "widget on" },
			{ label: "Disable widget endpoint", args: "widget off" },
			{ label: "Rotate widget key", args: "widget key" },
		],
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix.toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			activeCtx = ctx;
			reloadConfig();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0] || "open";
			const arg = parts[1]?.toLowerCase();
			switch (sub.toLowerCase()) {
				case "open":
				case "panel":
				case "web":
					if (isInteractive(ctx)) {
						await openPanel(ctx);
						return;
					}
					ctx.ui.notify(usageText(await store.get(), config, presence?.state ?? "off").replace(/\n+/g, " · "), "info");
					return;
				case "usage":
				case "stats":
					await showUsage(ctx, await store.get(), config, presence?.state ?? "off");
					return;
				case "on":
				case "off": {
					const enabled = sub.toLowerCase() === "on";
					await applyConfig(sanitizeConfig({ ...config, presence: { ...config.presence, enabled } }, config));
					if (enabled && !isValidClientId(config.presence.clientId)) {
						ctx.ui.notify("flex: set a Discord application id first", "warning");
						if (isInteractive(ctx)) await openPanel(ctx);
						return;
					}
					ctx.ui.notify(`flex: presence ${presence?.state ?? (enabled ? "starting" : "off")}`, "info");
					return;
				}
				case "reconnect":
					stopPresence();
					await syncPresence(true);
					ctx.ui.notify(`flex: presence ${presence?.state ?? "off"}`, "info");
					return;
				case "refresh":
					store.invalidate();
					await syncPresence(true);
					ctx.ui.notify(`flex: rescanning sessions · ${describeStatus(await store.get())}`, "info");
					return;
				case "status":
					ctx.ui.notify(describeStatus(await store.get()), "info");
					return;
				case "widget": {
					if (arg === "on" || arg === "enable") {
						await setWidgetEnabled(true);
						ctx.ui.notify(`flex: ${widgetStatusText()} · tunnel port ${config.widget.port} and paste the https URL into the widget site`, "info");
					} else if (arg === "off" || arg === "disable") {
						await setWidgetEnabled(false);
						ctx.ui.notify("flex: widget off", "info");
					} else if (arg === "key" || arg === "regenerate") {
						await applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config));
						ctx.ui.notify(`flex: widget key rotated · ${widgetStatusText()}`, "info");
					} else {
						ctx.ui.notify(`flex: ${widgetStatusText()} · tunnel port ${config.widget.port} (cloudflared/ngrok) and use the same path with ?key=`, "info");
					}
					return;
				}
				case "help":
					ctx.ui.notify("/gr flex · /gr flex usage · /gr flex on|off · /gr flex status · /gr flex reconnect · /gr flex refresh · /gr flex widget on|off|key", "info");
					return;
				default:
					ctx.ui.notify(`flex: unknown "${sub}" · try /gr flex help`, "warning");
			}
		},
	};
	contributeSettings(pi, [{
		id: "flex", label: "flex", run: command.handler,
		getArgumentCompletions: command.getArgumentCompletions,
		open: async (ctx) => {
			const choice = await ctx.ui.select("flex", command.entries.map((entry) => entry.label));
			const selected = command.entries.find((entry) => entry.label === choice);
			if (selected) await command.handler(selected.args, ctx);
		},
	}]);

	const startSession = (ctx: ExtensionContext): void => {
		clearTimeout(updateTimer);
		clearInterval(refreshTimer);
		clearInterval(selectionTimer);
		clearInterval(heartbeatTimer);
		updateTimer = refreshTimer = selectionTimer = heartbeatTimer = undefined;
		stopPresence();
		stopWidget();
		self = undefined;
		presence = undefined;
		presenceState = "off";
		presenceError = "";
		reportedPresenceError = "";
		widgetError = "";
		reportedWidgetError = "";
		widgetSnapshotAt = 0;
		lastActivity = 0;
		stopped = false;
		activeCtx = ctx;
		startOfSession = Date.now();
		reloadConfig();
		interactive = isInteractive(ctx);
		if (!interactive) return;
		publishSelfProcess();
		heartbeatTimer = setInterval(publishSelfProcess, 15_000);
		heartbeatTimer.unref();
		startTimers();
		void syncWidget().catch(reportError);
		if (!config.presence.enabled) return;
		if (!isValidClientId(config.presence.clientId)) return;
		void syncPresence(true).catch(reportError);
	};

	pi.on("session_start", (_event, ctx) => {
		startSession(ctx);
	});

	pi.on("input", (event) => {
		if (interactive && event.source !== "extension") {
			lastActivity = Date.now();
			publishSelfProcess();
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user" || !interactive) return;
		activeCtx = ctx;
		publishSelfProcess();
		schedulePresence(400);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!interactive) return;
		activeCtx = ctx;
		publishSelfProcess();
		schedulePresence(500);
	});

	const onMetaChange = (_event: unknown, ctx: ExtensionContext) => {
		if (!interactive) return;
		activeCtx = ctx;
		publishSelfProcess();
		schedulePresence(300);
	};
	pi.on("model_select", onMetaChange);
	pi.on("thinking_level_select", onMetaChange);
	pi.on("session_info_changed", onMetaChange);

	pi.on("session_shutdown", () => {
		stopped = true;
		clearTimeout(updateTimer);
		clearInterval(refreshTimer);
		clearInterval(selectionTimer);
		clearInterval(heartbeatTimer);
		stopPresence();
		stopWidget();
		removeProcess();
		self = undefined;
		presence = undefined;
		panel?.close();
		panel = undefined;
		activeCtx = undefined;
	});
}
