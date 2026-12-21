import { dateKey } from "../format.ts";
import { isRecord, isRecordOf } from "../util.ts";
import { addCount, addTotals, emptyCount, emptyTotals, isUsageCount, isUsageTotals, type UsageTotals } from "../session.ts";
import type { ModelUsage } from "./usage-parser.ts";

export type SessionToolUsage = { calls: number; errors: number; durationMs: number };

/** Per-session metrics shared by parsed sessions and their cached summary. */
export type SessionMetrics = {
	models: Record<string, ModelUsage>;
	tools: Record<string, SessionToolUsage>;
	userMessages: number;
	assistantMs: number;
	longestRun: number;
	peakContext: number;
	compactions: number;
	assistantOutput: boolean;
	stops: Record<string, number>;
};

export type SessionSummary = SessionMetrics & {
	id: string;
	project: string;
	label: string;
	startedAt: number;
	endedAt: number;
	totals: UsageTotals;
	activeDays: number;
};

const pick = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
	Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;

export const SESSION_SCOPES = ["today", "week", "month", "allTime", "last7", "last30", "last90"] as const;
export type SessionScopeId = (typeof SESSION_SCOPES)[number];

const TOOL_KEYS = ["calls", "errors", "durationMs"] as const;
const SESSION_STRING_KEYS = ["id", "project", "label"] as const;
const SESSION_NUMBER_KEYS = ["startedAt", "endedAt", "userMessages", "assistantMs", "longestRun", "peakContext", "compactions", "activeDays"] as const;
const EMPTY_TOOL: SessionToolUsage = { calls: 0, errors: 0, durationMs: 0 };

const isToolUsage = (value: unknown): value is SessionToolUsage => isRecord(value) && TOOL_KEYS.every((key) => typeof value[key] === "number");
export const isSessionSummary = (value: unknown): value is SessionSummary => isRecord(value)
	&& SESSION_STRING_KEYS.every((key) => typeof value[key] === "string")
	&& SESSION_NUMBER_KEYS.every((key) => typeof value[key] === "number")
	&& typeof value.assistantOutput === "boolean"
	&& isUsageTotals(value.totals)
	&& isRecordOf(value.models, isUsageCount)
	&& isRecordOf(value.tools, isToolUsage)
	&& isRecordOf(value.stops, (count): count is number => typeof count === "number");

const summarizeTools = (tools: Record<string, SessionToolUsage>): SessionToolUsage =>
	Object.fromEntries(
		TOOL_KEYS.map((key) => [key, Object.values(tools).reduce((sum, tool) => sum + tool[key], 0)]),
	) as SessionToolUsage;

const sortTools = (tools: Record<string, SessionToolUsage>) =>
	Object.entries(tools)
		.map(([tool, usage]) => Object.assign({ tool }, usage))
		.sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs || a.tool.localeCompare(b.tool));
const sortStops = (stops: Record<string, number>) =>
	Object.entries(stops)
		.map(([reason, count]) => ({ reason, count }))
		.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

/** A session only counts in the review when it produced something: spend, a tool call, or actual assistant output. */
const isMeaningfulSession = (session: SessionSummary): boolean =>
	session.totals.total > 0
	|| session.totals.cost > 0
	|| Object.values(session.tools).some((tool) => tool.calls > 0)
	|| session.assistantOutput;
const recordOf = (session: SessionSummary, tools: SessionToolUsage) => ({
	id: session.id,
	label: session.label || session.project || "unknown",
	project: session.project || "unknown",
	date: dateKey(new Date(session.endedAt)),
	total: session.totals.total,
	cost: session.totals.cost,
	messages: session.totals.messages,
	toolCalls: tools.calls,
	durationMs: Math.max(0, session.endedAt - session.startedAt),
});

export type SessionRecord = ReturnType<typeof recordOf>;

const newProject = (project: string, label: string) =>
	Object.assign({ project, label, sessions: 0, toolCalls: 0, toolErrors: 0, durationMs: 0 }, emptyCount());
const newModel = (model: string) => Object.assign({ model, sessions: 0 }, emptyCount());

function aggregateScope(sessions: readonly SessionSummary[]) {
	const scope = {
		totals: emptyTotals(),
		tools: {} as Record<string, SessionToolUsage>,
		projects: {} as Record<string, ReturnType<typeof newProject>>,
		models: {} as Record<string, ReturnType<typeof newModel>>,
		stops: {} as Record<string, number>,
	};

	const sessionRecords = sessions.map((session) => recordOf(session, summarizeTools(session.tools)));
	for (const session of sessions) {
		addTotals(scope.totals, session.totals);
		const counts = summarizeTools(session.tools);
		for (const [tool, usage] of Object.entries(session.tools)) {
			const row = (scope.tools[tool] ??= { ...EMPTY_TOOL });
			Object.assign(row, {
				calls: row.calls + usage.calls,
				errors: row.errors + usage.errors,
				durationMs: row.durationMs + usage.durationMs,
			});
		}
		const key = session.project || "unknown";
		const project = (scope.projects[key] ??= newProject(key, session.label || key));
		project.label = session.label || key;
		project.sessions++;
		addCount(project, session.totals);
		project.toolCalls += counts.calls;
		project.toolErrors += counts.errors;
		project.durationMs += Math.max(0, session.endedAt - session.startedAt);
		for (const [model, usage] of Object.entries(session.models)) {
			const row = (scope.models[model] ??= newModel(model));
			row.sessions++;
			addCount(row, usage);
		}
		for (const [reason, count] of Object.entries(session.stops)) {
			scope.stops[reason] = (scope.stops[reason] ?? 0) + count;
		}
	}

	const records = {
		heaviest: sessionRecords.reduce<SessionRecord | null>((chosen, record) => !chosen || record.total > chosen.total ? record : chosen, null),
		longest: sessionRecords.reduce<SessionRecord | null>((chosen, record) => !chosen || record.durationMs > chosen.durationMs ? record : chosen, null),
		tooliest: sessionRecords.reduce<SessionRecord | null>((chosen, record) => !chosen || record.toolCalls > chosen.toolCalls ? record : chosen, null),
		turniest: sessionRecords.reduce<SessionRecord | null>((chosen, record) => !chosen || record.messages > chosen.messages ? record : chosen, null),
	};

	const metrics = {
		toolCalls: Object.values(scope.projects).reduce((sum, project) => sum + project.toolCalls, 0),
		toolErrors: Object.values(scope.projects).reduce((sum, project) => sum + project.toolErrors, 0),
		toolDurationMs: Object.values(scope.tools).reduce((sum, tool) => sum + tool.durationMs, 0),
		assistantMs: sessions.reduce((sum, session) => sum + session.assistantMs, 0),
		userMessages: sessions.reduce((sum, session) => sum + session.userMessages, 0),
		activeMs: Object.values(scope.projects).reduce((sum, project) => sum + project.durationMs, 0),
		longestRun: sessions.reduce((max, session) => Math.max(max, session.longestRun), 0),
		peakContext: sessions.reduce((max, session) => Math.max(max, session.peakContext), 0),
		compactions: sessions.reduce((sum, session) => sum + session.compactions, 0),
	};

	return {
		sessions: sessions.length,
		totals: scope.totals,
		...metrics,
		tools: sortTools(scope.tools),
		projects: Object.values(scope.projects).sort((a, b) => b.total - a.total || b.sessions - a.sessions || a.label.localeCompare(b.label)),
		models: Object.values(scope.models).sort((a, b) => b.total - a.total || b.messages - a.messages || a.model.localeCompare(b.model)),
		stops: sortStops(scope.stops),
		records,
	};
}

export type SessionToolRow = ReturnType<typeof sortTools>[number];

export type SessionProjectRow = ReturnType<typeof aggregateScope>["projects"][number];

export type SessionModelRow = ReturnType<typeof newModel>;

export type SessionScopeStats = ReturnType<typeof aggregateScope>;

const toPanelRow = (session: SessionSummary) => {
	const counts = summarizeTools(session.tools);
	const project = session.project || "unknown";
	const models = Object.entries(session.models)
		.map(([model, usage]) => Object.assign({ model, sessions: 1 }, usage))
		.sort((a, b) => b.total - a.total || a.model.localeCompare(b.model));
	return {
		...pick(session, ["id", "startedAt", "endedAt", "totals", "assistantMs", "userMessages", "longestRun", "peakContext", "compactions", "activeDays"]),
		project,
		label: session.label || project,
		durationMs: Math.max(0, session.endedAt - session.startedAt),
		models,
		tools: sortTools(session.tools),
		toolCalls: counts.calls,
		toolErrors: counts.errors,
		toolDurationMs: counts.durationMs,
		stops: sortStops(session.stops),
	};
};

export type PanelSessionRow = ReturnType<typeof toPanelRow>;

export function buildSessionReview(sessions: readonly SessionSummary[], now = new Date()) {
	const sorted = sessions
		.filter((session) => isMeaningfulSession(session) && Number.isFinite(session.startedAt) && Number.isFinite(session.endedAt))
		.sort((a, b) => b.endedAt - a.endedAt || b.startedAt - a.startedAt || a.id.localeCompare(b.id));
	const [today, week, month] = [0, 6, 29].map((daysAgo) =>
		new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime()) as [number, number, number];
	const scopeSessions: Record<SessionScopeId, readonly SessionSummary[]> = {
		today: sorted.filter((session) => session.endedAt >= today),
		week: sorted.filter((session) => session.endedAt >= week),
		month: sorted.filter((session) => session.endedAt >= month),
		allTime: sorted,
		last7: sorted.slice(0, 7),
		last30: sorted.slice(0, 30),
		last90: sorted.slice(0, 90),
	};
	const scopes = Object.fromEntries(
		SESSION_SCOPES.map((scope) => [scope, aggregateScope(scopeSessions[scope])]),
	) as Record<SessionScopeId, SessionScopeStats>;
	return {
		scopes,
		recent: sorted.slice(0, 20).map(toPanelRow),
	};
}

export type SessionReview = ReturnType<typeof buildSessionReview>;

export const emptySessionReview = (): SessionReview => buildSessionReview([]);
