import { basename } from "node:path";
import type { PresenceState, ProcessInfo } from "./processes.ts";
import { emptyTotals } from "./totals.ts";
import type { FlexConfig } from "./config.ts";
import type { ModelUsage } from "./usage-parser.ts";
import type { ProjectUsage, UsageStats } from "./usage-aggregate.ts";
import { emptySessionReview, type SessionReview } from "./session-stats.ts";
import { buildVariables, VARIABLE_INFO, type VariableContext } from "./variables.ts";
import { widgetLocalUrl } from "./widget.ts";

export interface PanelModelRow extends ModelUsage {
	model: string;
}

export interface PanelProjectRow extends ProjectUsage {
	project: string;
}

export interface PanelWindowRow {
	pid: number;
	project: string;
	branch: string;
	model: string;
	contextPercent: number | null;
	sessionTokens: number;
	sessionCost: number;
	streaming: boolean;
	selected: boolean;
}

export type PanelWidgetState = FlexConfig["widget"] & {
	running: boolean;
	error?: string;
	snapshotAt?: number;
	/** Loopback endpoint; swap the host for the tunnel host before pasting it into the widget site. */
	url: string;
};

export interface PanelState {
	config: FlexConfig["presence"];
	widget: PanelWidgetState;
	usage: FlexConfig["usage"];
	vars: Record<string, string>;
	varInfo: typeof VARIABLE_INFO;
	stats: {
		periods: { today: UsageStats["today"]; week: UsageStats["week"]; month: UsageStats["month"]; allTime: UsageStats["allTime"] };
		models: PanelModelRow[];
		modelsByPeriod?: { today: PanelModelRow[]; week: PanelModelRow[]; month: PanelModelRow[]; allTime: PanelModelRow[] };
		modelCount: number;
		projects: PanelProjectRow[];
		projectsByPeriod?: { today: PanelProjectRow[]; week: PanelProjectRow[]; month: PanelProjectRow[]; allTime: PanelProjectRow[] };
		projectCount: number;
		streaks: UsageStats["streaks"];
		rhythm: UsageStats["rhythm"];
		rhythmByPeriod: UsageStats["rhythmByPeriod"];
		todayHours: UsageStats["todayHours"];
		recentDays: UsageStats["recentDays"];
		yearDays: UsageStats["yearDays"];
		allDays: UsageStats["allDays"];
		sessions: number;
		sessionsByPeriod: UsageStats["sessionsByPeriod"];
		updatedAt: number;
	};
	sessions: SessionReview;
	presence: {
		status: PresenceState;
		error?: string;
		startedAt: number;
	};
	meta: {
		configPath: string;
		cachePath: string;
		sessionDirs: string[];
		source: FlexConfig["source"];
		processes: number;
		isLocal: boolean;
		selectedPid: number;
		model?: string;
		provider?: string;
		project: string;
		branch: string;
		thinking?: string;
		contextPercent: number | null;
		sessionTokens: number;
		sessionCost: number;
		sessionName: string;
		streaming: boolean;
		startedAt: number;
		windows: PanelWindowRow[];
	};
}

const sortByTotal = <T extends { total: number }>(map: Record<string, T> | undefined): [string, T][] =>
	Object.entries(map ?? {}).sort((a, b) => b[1].total - a[1].total);

const sortModels = (map: Record<string, ModelUsage> | undefined): PanelModelRow[] =>
	sortByTotal(map).map(([model, usage]) => ({ model, ...usage }));

const sortProjects = (map: Record<string, ProjectUsage> | undefined): PanelProjectRow[] =>
	sortByTotal(map).map(([project, usage]) => ({ ...usage, project: usage.label || project }));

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
	widgetStatus?: { running: boolean; error?: string; snapshotAt?: number };
	startOfSession: number;
	configPath: string;
	cachePath: string;
	sessionDirs: string[];
}): PanelState {
	const { config, stats, processes, selected, local, localContext, cwd } = input;
	const vars = buildVariables(
		localContext ?? {
			stats,
			model: selected?.model,
			provider: selected?.provider,
			project: selected?.project || (cwd ? basename(cwd) : ""),
			cwd: selected?.cwd || cwd || "",
			sessionId: selected?.sessionId,
			sessionName: selected?.sessionName,
			session: { ...emptyTotals(), total: selected?.sessionTokens ?? 0, cost: selected?.sessionCost ?? 0 },
			context: selected ? { tokens: null, percent: selected.contextPercent, window: 0 } : undefined,
			thinking: selected?.thinking,
			gitBranch: selected?.branch,
			processes: processes.length,
			startedAt: selected?.startedAt ?? input.startOfSession,
		},
	);
	const models = sortModels(stats.models);
	const projects = sortProjects(stats.projects);
	return {
		config: config.presence,
		widget: {
			...config.widget,
			running: input.widgetStatus?.running ?? false,
			error: input.widgetStatus?.error,
			snapshotAt: input.widgetStatus?.snapshotAt,
			url: config.widget.key ? widgetLocalUrl(config.widget.port, config.widget.key) : "",
		},
		usage: config.usage,
		vars,
		varInfo: VARIABLE_INFO,
		stats: {
			periods: { today: stats.today, week: stats.week, month: stats.month, allTime: stats.allTime },
			models,
			modelsByPeriod: stats.modelsByPeriod
				? {
						today: sortModels(stats.modelsByPeriod.today),
						week: sortModels(stats.modelsByPeriod.week),
						month: sortModels(stats.modelsByPeriod.month),
						allTime: models,
					}
				: undefined,
			modelCount: Object.keys(stats.models).length,
			projects,
			projectsByPeriod: stats.projectsByPeriod
				? {
						today: sortProjects(stats.projectsByPeriod.today),
						week: sortProjects(stats.projectsByPeriod.week),
						month: sortProjects(stats.projectsByPeriod.month),
						allTime: projects,
					}
				: undefined,
			projectCount: projects.length,
			streaks: stats.streaks,
			rhythm: stats.rhythm,
			rhythmByPeriod: stats.rhythmByPeriod,
			todayHours: stats.todayHours,
			recentDays: stats.recentDays,
			yearDays: stats.yearDays,
			allDays: stats.allDays,
			sessions: stats.sessions,
			sessionsByPeriod: stats.sessionsByPeriod,
			updatedAt: stats.updatedAt,
		},
		sessions: stats.sessionReview ?? emptySessionReview(),
		presence: {
			status: local ? input.presenceState : selected?.presence ?? "off",
			error: local ? input.presenceError : selected?.presenceError || undefined,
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
			windows: [...processes]
				.sort((a, b) => b.lastActivity - a.lastActivity || b.sessionTokens - a.sessionTokens)
				.map((entry) => ({
					pid: entry.pid,
					project: entry.project,
					branch: entry.branch,
					model: entry.model,
					contextPercent: entry.contextPercent,
					sessionTokens: entry.sessionTokens,
					sessionCost: entry.sessionCost,
					streaming: !!entry.streaming,
					selected: entry.pid === selected?.pid,
				})),
		},
	};
}
