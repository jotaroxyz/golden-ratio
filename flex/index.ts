import { existsSync } from "node:fs";
import { basename, join, relative, isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { configPath, dataDir } from "../config.ts";
import { contributeSettings } from "../settings.ts";
import { openBrowser } from "../web.ts";
import { isValidClientId, loadConfig, readConfigStamp, sanitizeConfig, saveConfig, type FlexConfig } from "./config.ts";
import { clockTime, compactTokens, formatCost } from "./format.ts";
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
import { createUsageStore, type UsageStats } from "./usage.ts";
import { buildVariables, gitBranch, type VariableContext } from "./variables.ts";
import { usageText, showUsage } from "./view.ts";
import { startPanel, type Panel } from "./web/server.ts";

const SUBCOMMANDS = ["open", "usage", "on", "off", "status", "reconnect", "refresh", "help"];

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
		// Rewriting our own lock doubles as the liveness heartbeat other windows check.
		if (!lock.claim()) return;
		if (!presence || presence.state === "off" || push) {
			const epoch = ++presenceEpoch;
			await pushActivity(ctx, processes.length, epoch);
		}
	};

	const schedulePresence = (delay = 600) => {
		clearTimeout(updateTimer);
		updateTimer = setTimeout(() => void syncPresence(true).catch(reportError), delay);
		updateTimer.unref();
	};

	const intervalMs = () => Math.max(15, config.presence.updateIntervalSec) * 1000;

	const startRefreshTimer = () => {
		clearInterval(refreshTimer);
		refreshTimer = setInterval(() => {
			void reloadConfig().then(() => syncPresence(true)).catch(reportError);
		}, intervalMs());
		refreshTimer.unref();
	};

	let configStamp: string | undefined;
	const reloadConfig = async () => {
		const stamp = readConfigStamp();
		if (stamp === configStamp) return;
		const next = await loadConfig();
		if (stopped) return;
		configStamp = stamp;
		const intervalChanged = next.presence.updateIntervalSec !== config.presence.updateIntervalSec;
		config = next;
		if (intervalChanged && interactive) startRefreshTimer();
	};

	const startTimers = () => {
		startRefreshTimer();
		clearInterval(selectionTimer);
		// Ownership is checked faster than the card refreshes so a window switch hands over quickly.
		selectionTimer = setInterval(() => {
			void reloadConfig().then(() => syncPresence(false)).catch(reportError);
		}, 5000);
		selectionTimer.unref();
	};

	const storeConfig = async (next: FlexConfig): Promise<void> => {
		await saveConfig(next);
		configStamp = readConfigStamp();
		config = next;
		if (interactive) startRefreshTimer();
		publishSelfProcess();
	};

	const panelState = async () => {
		await reloadConfig();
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
			startOfSession,
			configPath: configPath(),
			cachePath: statePath("usage-cache.json"),
			sessionDirs: scannedDirs(),
		});
	};

	const panelSave = async (body: unknown) => {
		await reloadConfig();
		const patch = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
		const presencePatch =
			patch.presence && typeof patch.presence === "object" ? { ...config.presence, ...patch.presence } : config.presence;
		const next = sanitizeConfig(
			{ source: config.source, presence: presencePatch, usage: patch.usage ?? config.usage },
			config,
		);
		await storeConfig(next);
		if (!config.presence.enabled || !isValidClientId(config.presence.clientId)) {
			stopPresence();
		} else {
			if (presence && presence.clientId !== config.presence.clientId) presence.stop();
			await syncPresence(true);
		}
		return { ok: true };
	};

	const panelSource = async (body: unknown) => {
		await reloadConfig();
		const source = body && typeof body === "object" ? (body as Record<string, unknown>).source : undefined;
		const next = sanitizeConfig({ ...config, source }, config);
		await storeConfig(next);
		await syncPresence(false);
		return { ok: true };
	};

	const openPanel = async (ctx: ExtensionCommandContext): Promise<void> => {
		void store.get().catch(() => {});
		if (panel?.closed()) panel = undefined;
		if (!panel) {
			panel = await startPanel({
				state: panelState,
				save: panelSave,
				source: panelSource,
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
		return `presence ${state} (${client}, every ${config.presence.updateIntervalSec}s) · source ${config.source} (${windows}) · usage ${compactTokens(stats.allTime.total)} tokens / ${formatCost(stats.allTime.cost)} · ${stats.sessions} sessions · scanned ${clockTime(new Date(stats.updatedAt))}`;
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
		],
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix.toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			activeCtx = ctx;
			await reloadConfig();
			const sub = args.trim().split(/\s+/)[0] || "open";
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
					const next = sanitizeConfig({ ...config, presence: { ...config.presence, enabled } }, config);
					await storeConfig(next);
					if (!enabled) stopPresence();
					else if (!isValidClientId(config.presence.clientId)) {
						ctx.ui.notify("flex: set a Discord application id first", "warning");
						if (isInteractive(ctx)) await openPanel(ctx);
						return;
					} else await syncPresence(true);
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
				case "help":
					ctx.ui.notify("/gr flex · /gr flex usage · /gr flex on|off · /gr flex status · /gr flex reconnect · /gr flex refresh", "info");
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

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		startOfSession = Date.now();
		await reloadConfig();
		interactive = isInteractive(ctx);
		if (!interactive) return;
		publishSelfProcess();
		heartbeatTimer = setInterval(publishSelfProcess, 15_000);
		heartbeatTimer.unref();
		startTimers();
		if (!config.presence.enabled) return;
		if (!isValidClientId(config.presence.clientId)) {
			ctx.ui.notify("flex: presence is on but has no Discord application id. Run /gr flex.", "warning");
			return;
		}
		void syncPresence(true).catch(reportError);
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
		removeProcess();
		self = undefined;
		presence = undefined;
		panel?.close();
		panel = undefined;
		activeCtx = undefined;
	});
}
