import type { PresenceState, ProcessInfo } from "./processes.ts";
import { emptyTotals } from "../session.ts";
import { projectLabel } from "../paths.ts";
import type { FlexConfig } from "./config.ts";
import type { ModelUsage } from "./usage-parser.ts";
import type { ByPeriod, ProjectUsage, UsageStats } from "./usage-aggregate.ts";
import { emptySessionReview } from "./session-stats.ts";
import { buildVariables, processVariableContext, VARIABLE_INFO, type VariableContext } from "./variables.ts";
import { widgetLocalUrl } from "./widget.ts";

const sortByTotal = <T extends { total: number }>(map: Record<string, T> | undefined): [string, T][] =>
	Object.entries(map ?? {}).sort((a, b) => b[1].total - a[1].total);

const sortModels = (map: Record<string, ModelUsage> | undefined) =>
	sortByTotal(map).map(([model, usage]) => ({ model, ...usage }));

const sortProjects = (map: Record<string, ProjectUsage> | undefined) =>
	sortByTotal(map).map(([project, usage]) => ({ ...usage, project: usage.label || project }));

const periodRows = <T, R>(byPeriod: ByPeriod<T> | undefined, map: (value: T) => R, allTime: R): ByPeriod<R> | undefined =>
	byPeriod && { today: map(byPeriod.today), week: map(byPeriod.week), month: map(byPeriod.month), allTime };

export function buildPanelState(input: {
	config: FlexConfig;
	stats: UsageStats;
	processes: ProcessInfo[];
	selected?: ProcessInfo;
	local: boolean;
	localContext?: VariableContext;
	cwd?: string;
	presenceState: PresenceState;
	presenceError?: string;
	effectivePresence?: { state: PresenceState; error?: string; local?: boolean };
	effectiveWidget?: { running: boolean; error?: string; snapshotAt?: number; port?: number };
	widgetStatus?: { running: boolean; error?: string; snapshotAt?: number; port?: number };
	startOfSession: number;
	configPath: string;
	cachePath: string;
	sessionDirs: string[];
}) {
	const { config, stats, processes, selected, local, localContext, cwd } = input;
	const fallbackContext: VariableContext = {
		stats,
		model: selected?.model,
		provider: selected?.provider,
		project: selected?.project || (cwd ? projectLabel(cwd) : ""),
		cwd: selected?.cwd || cwd || "",
		sessionId: selected?.sessionId,
		sessionName: selected?.sessionName,
		session: { ...emptyTotals(), total: selected?.sessionTokens ?? 0, cost: selected?.sessionCost ?? 0 },
		context: selected ? { tokens: null, percent: selected.contextPercent, window: 0 } : undefined,
		thinking: selected?.thinking,
		gitBranch: selected?.branch,
		processes: processes.length,
		startedAt: selected?.startedAt ?? input.startOfSession,
	};
	const vars = buildVariables(localContext ?? (selected ? processVariableContext(selected, stats, processes.length) : fallbackContext));
	const presence = input.effectivePresence
		? { status: input.effectivePresence.state, error: input.effectivePresence.error || undefined }
		: local
			? { status: input.presenceState, error: input.presenceError }
			: { status: selected?.presence ?? "off", error: selected?.presenceError || undefined };

	const widgetStatus = input.effectiveWidget ?? (!local && selected?.widget ? selected.widget : input.widgetStatus);
	const { today, week, month, allTime, models: modelMap, modelsByPeriod, projects: projectMap, projectsByPeriod, sessionReview, ...metrics } = stats;
	const models = sortModels(modelMap);
	const projects = sortProjects(projectMap);

	const windows = [...processes].sort((a, b) => b.lastActivity - a.lastActivity || b.sessionTokens - a.sessionTokens).map((entry) => ({
		pid: entry.pid,
		project: entry.project,
		branch: entry.branch,
		model: entry.model,
		contextPercent: entry.contextPercent,
		sessionTokens: entry.sessionTokens,
		sessionCost: entry.sessionCost,
		streaming: !!entry.streaming,
		selected: entry.pid === selected?.pid,
	}));

	return {
		config: config.presence,
		widget: {
			...config.widget,
			running: widgetStatus?.running ?? false,
			error: widgetStatus?.error,
			snapshotAt: widgetStatus?.snapshotAt,
			/** Loopback endpoint; swap the host for the tunnel host before pasting it into the widget site. */
			url: config.widget.key ? widgetLocalUrl(config.widget.port, config.widget.key) : "",
		},
		usage: config.usage,
		vars,
		varInfo: VARIABLE_INFO,
		stats: {
			periods: { today, week, month, allTime },
			models,
			modelsByPeriod: periodRows(modelsByPeriod, sortModels, models),
			modelCount: models.length,
			projects,
			projectsByPeriod: periodRows(projectsByPeriod, sortProjects, projects),
			projectCount: projects.length,
			...metrics,
		},
		sessions: sessionReview ?? emptySessionReview(),
		presence: {
			status: presence.status,
			error: presence.error,
			local: input.effectivePresence?.local ?? local,
			startedAt: selected?.startedAt ?? input.startOfSession,
		},
		meta: {
			configPath: input.configPath,
			cachePath: input.cachePath,
			sessionDirs: input.sessionDirs,
			source: config.source,
			processes: processes.length,
			isLocal: local,
			selectedPid: selected?.pid ?? process.pid,
			model: selected?.model,
			provider: selected?.provider,
			project: selected?.project ?? "",
			branch: selected?.branch ?? "",
			thinking: selected?.thinking,
			contextPercent: selected?.contextPercent ?? null,
			sessionTokens: selected?.sessionTokens ?? 0,
			sessionCost: selected?.sessionCost ?? 0,
			sessionName: selected?.sessionName ?? "",
			streaming: Boolean(selected?.streaming),
			startedAt: selected?.startedAt ?? input.startOfSession,
			windows,
		},
	};
}

export type PanelState = ReturnType<typeof buildPanelState>;

export type PanelModelRow = PanelState["stats"]["models"][number];

export type PanelProjectRow = PanelState["stats"]["projects"][number];
