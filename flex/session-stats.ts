import { dateKey } from "../format.ts";
import { isRecord } from "../util.ts";
import { addCount, addTotals, emptyCount, emptyTotals, type UsageTotals } from "../session.ts";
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
	/** Globally unique identity for this session file; header ids are only unique within a parent. */
	key?: string;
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

const COUNT_KEYS = ["total", "cost", "messages"] as const;
const TOTAL_KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total", "cost", "messages"] as const;
const SESSION_STRING_KEYS = ["id", "project", "label"] as const;
const SESSION_NUMBER_KEYS = ["startedAt", "endedAt", "userMessages", "assistantMs", "longestRun", "peakContext", "compactions", "activeDays"] as const;
const EMPTY_TOOL: SessionToolUsage = { calls: 0, errors: 0, durationMs: 0 };
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const isToolUsage = (value: unknown): value is SessionToolUsage =>
	isRecord(value) && typeof value.calls === "number" && typeof value.errors === "number" && typeof value.durationMs === "number";
const isModelMap = (value: unknown): value is Record<string, ModelUsage> => {
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const bucket = value[key];
		if (!isRecord(bucket)) return false;
		for (const countKey of COUNT_KEYS) if (typeof bucket[countKey] !== "number") return false;
	}
	return true;
};
const isToolMap = (value: unknown): value is Record<string, SessionToolUsage> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isToolUsage(value[key])) return false;
	return true;
};
const isStopMap = (value: unknown): value is Record<string, number> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && typeof value[key] !== "number") return false;
	return true;
};
const isUsageTotalsRecord = (value: unknown): value is UsageTotals => {
	if (!isRecord(value)) return false;
	for (const key of TOTAL_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};

export const isSessionSummary = (value: unknown): value is SessionSummary => {
	if (!isRecord(value)) return false;
	for (const key of SESSION_STRING_KEYS) if (typeof value[key] !== "string") return false;
	if (value.key !== undefined && typeof value.key !== "string") return false;
	for (const key of SESSION_NUMBER_KEYS) if (typeof value[key] !== "number") return false;
	return typeof value.assistantOutput === "boolean"
		&& isUsageTotalsRecord(value.totals)
		&& isModelMap(value.models)
		&& isToolMap(value.tools)
		&& isStopMap(value.stops);
};

const summarizeTools = (tools: Record<string, SessionToolUsage>): SessionToolUsage => {
	const counts: SessionToolUsage = { calls: 0, errors: 0, durationMs: 0 };
	for (const key in tools) {
		if (!Object.hasOwn(tools, key)) continue;
		const tool = tools[key];
		if (!tool) continue;
		counts.calls += tool.calls;
		counts.errors += tool.errors;
		counts.durationMs += tool.durationMs;
	}
	return counts;
};

const sortTools = (tools: Record<string, SessionToolUsage>) =>
	Object.entries(tools)
		.map(([tool, usage]) => Object.assign({ tool }, usage))
		.sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs || a.tool.localeCompare(b.tool));
const sortStops = (stops: Record<string, number>) =>
	Object.entries(stops)
		.map(([reason, count]) => ({ reason, count }))
		.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

/** A session only counts when it produced something: spend, a tool call, or actual assistant output. */
export const hasSessionActivity = (
	totals: UsageTotals,
	tools: Record<string, SessionToolUsage>,
	assistantOutput: boolean,
): boolean => {
	if (totals.total > 0 || totals.cost > 0 || assistantOutput) return true;
	for (const key in tools) {
		if (!Object.hasOwn(tools, key)) continue;
		const tool = tools[key];
		if (tool && tool.calls > 0) return true;
	}
	return false;
};

export const isMeaningfulSession = (session: SessionSummary): boolean =>
	hasSessionActivity(session.totals, session.tools, session.assistantOutput);

const recordOf = (session: SessionSummary, tools: SessionToolUsage) => {
	const project = session.project || "unknown";
	return {
		id: session.id,
		key: session.key || session.id,
		label: session.label || project,
		project,
		date: dateKey(new Date(session.endedAt)),
		total: session.totals.total,
		cost: session.totals.cost,
		messages: session.totals.messages,
		toolCalls: tools.calls,
		durationMs: Math.max(0, session.endedAt - session.startedAt),
	};
};

export type SessionRecord = ReturnType<typeof recordOf>;

type DerivedSession = {
	session: SessionSummary;
	counts: SessionToolUsage;
	durationMs: number;
	record: SessionRecord;
};

const deriveSession = (session: SessionSummary): DerivedSession => {
	const counts = summarizeTools(session.tools);
	const record = recordOf(session, counts);
	return { session, counts, durationMs: record.durationMs, record };
};

const newProject = (project: string, label: string) =>
	Object.assign({ project, label, sessions: 0, toolCalls: 0, toolErrors: 0, durationMs: 0 }, emptyCount());
const newModel = (model: string) => Object.assign({ model, sessions: 0 }, emptyCount());

type ScopeAccumulator = {
	sessions: number;
	totals: UsageTotals;
	tools: Record<string, SessionToolUsage>;
	projects: Record<string, ReturnType<typeof newProject>>;
	models: Record<string, ReturnType<typeof newModel>>;
	stops: Record<string, number>;
	assistantMs: number;
	userMessages: number;
	longestRun: number;
	peakContext: number;
	compactions: number;
	records: {
		heaviest: SessionRecord | null;
		longest: SessionRecord | null;
		tooliest: SessionRecord | null;
		turniest: SessionRecord | null;
	};
};

const newScope = (): ScopeAccumulator => ({
	sessions: 0,
	totals: emptyTotals(),
	tools: emptyRecord(),
	projects: emptyRecord(),
	models: emptyRecord(),
	stops: emptyRecord(),
	assistantMs: 0,
	userMessages: 0,
	longestRun: 0,
	peakContext: 0,
	compactions: 0,
	records: { heaviest: null, longest: null, tooliest: null, turniest: null },
});

const addDerived = (scope: ScopeAccumulator, derived: DerivedSession): void => {
	const { session, counts, durationMs, record } = derived;
	scope.sessions++;
	addTotals(scope.totals, session.totals);
	for (const [tool, usage] of Object.entries(session.tools)) {
		const row = (scope.tools[tool] ??= { ...EMPTY_TOOL });
		row.calls += usage.calls;
		row.errors += usage.errors;
		row.durationMs += usage.durationMs;
	}
	const key = session.project || "unknown";
	const label = session.label || key;
	const project = (scope.projects[key] ??= newProject(key, label));
	project.label = label;
	project.sessions++;
	addCount(project, session.totals);
	project.toolCalls += counts.calls;
	project.toolErrors += counts.errors;
	project.durationMs += durationMs;
	for (const [model, usage] of Object.entries(session.models)) {
		const row = (scope.models[model] ??= newModel(model));
		row.sessions++;
		addCount(row, usage);
	}
	for (const [reason, count] of Object.entries(session.stops)) {
		scope.stops[reason] = (scope.stops[reason] ?? 0) + count;
	}
	scope.assistantMs += session.assistantMs;
	scope.userMessages += session.userMessages;
	scope.longestRun = Math.max(scope.longestRun, session.longestRun);
	scope.peakContext = Math.max(scope.peakContext, session.peakContext);
	scope.compactions += session.compactions;
	const records = scope.records;
	if (!records.heaviest || record.total > records.heaviest.total || (record.total === records.heaviest.total && record.cost > records.heaviest.cost)) records.heaviest = record;
	if (!records.longest || record.durationMs > records.longest.durationMs) records.longest = record;
	if (!records.tooliest || record.toolCalls > records.tooliest.toolCalls) records.tooliest = record;
	if (!records.turniest || record.messages > records.turniest.messages) records.turniest = record;
};

const finalizeScope = (scope: ScopeAccumulator) => ({
	sessions: scope.sessions,
	totals: scope.totals,
	toolCalls: Object.values(scope.projects).reduce((sum, project) => sum + project.toolCalls, 0),
	toolErrors: Object.values(scope.projects).reduce((sum, project) => sum + project.toolErrors, 0),
	toolDurationMs: Object.values(scope.tools).reduce((sum, tool) => sum + tool.durationMs, 0),
	assistantMs: scope.assistantMs,
	userMessages: scope.userMessages,
	activeMs: Object.values(scope.projects).reduce((sum, project) => sum + project.durationMs, 0),
	longestRun: scope.longestRun,
	peakContext: scope.peakContext,
	compactions: scope.compactions,
	tools: sortTools(scope.tools),
	projects: Object.values(scope.projects).sort((a, b) => b.total - a.total || b.sessions - a.sessions || a.label.localeCompare(b.label)),
	models: Object.values(scope.models).sort((a, b) => b.total - a.total || b.messages - a.messages || a.model.localeCompare(b.model)),
	stops: sortStops(scope.stops),
	records: scope.records,
});

export type SessionToolRow = ReturnType<typeof sortTools>[number];

export type SessionProjectRow = ReturnType<typeof newProject>;

export type SessionModelRow = ReturnType<typeof newModel>;

export type SessionScopeStats = ReturnType<typeof finalizeScope>;

const toPanelRow = (session: SessionSummary, counts: SessionToolUsage, durationMs: number) => {
	const project = session.project || "unknown";
	const models = Object.entries(session.models)
		.map(([model, usage]) => Object.assign({ model, sessions: 1 }, usage))
		.sort((a, b) => b.total - a.total || a.model.localeCompare(b.model));
	return {
		...pick(session, ["id", "startedAt", "endedAt", "totals", "assistantMs", "userMessages", "longestRun", "peakContext", "compactions", "activeDays"]),
		key: session.key || session.id,
		project,
		label: session.label || project,
		durationMs,
		models,
		tools: sortTools(session.tools),
		toolCalls: counts.calls,
		toolErrors: counts.errors,
		toolDurationMs: counts.durationMs,
		stops: sortStops(session.stops),
	};
};

export type PanelSessionRow = ReturnType<typeof toPanelRow>;

export function buildSessionReview(sessions: Iterable<SessionSummary>, now = new Date()) {
	const derived: DerivedSession[] = [];
	for (const session of sessions) {
		if (isMeaningfulSession(session) && Number.isFinite(session.startedAt) && Number.isFinite(session.endedAt)) {
			derived.push(deriveSession(session));
		}
	}
	derived.sort((a, b) =>
		b.session.endedAt - a.session.endedAt
		|| b.session.startedAt - a.session.startedAt
		|| (a.session.key ?? a.session.id).localeCompare(b.session.key ?? b.session.id)
		|| a.session.id.localeCompare(b.session.id));
	const [today, week, month] = [0, 6, 29].map((daysAgo) =>
		new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime()) as [number, number, number];
	const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
	const accumulators: Record<SessionScopeId, ScopeAccumulator> = {
		today: newScope(),
		week: newScope(),
		month: newScope(),
		allTime: newScope(),
		last7: newScope(),
		last30: newScope(),
		last90: newScope(),
	};
	for (let index = 0; index < derived.length; index++) {
		const item = derived[index];
		if (!item) continue;
		const endedAt = item.session.endedAt;
		addDerived(accumulators.allTime, item);
		if (index < 7) addDerived(accumulators.last7, item);
		if (index < 30) addDerived(accumulators.last30, item);
		if (index < 90) addDerived(accumulators.last90, item);
		if (endedAt >= today && endedAt < tomorrow) addDerived(accumulators.today, item);
		if (endedAt >= week && endedAt < tomorrow) addDerived(accumulators.week, item);
		if (endedAt >= month && endedAt < tomorrow) addDerived(accumulators.month, item);
	}
	const scopes = Object.fromEntries(
		SESSION_SCOPES.map((scope) => [scope, finalizeScope(accumulators[scope])]),
	) as Record<SessionScopeId, SessionScopeStats>;
	return {
		scopes,
		recent: derived.slice(0, 20).map((item) => toPanelRow(item.session, item.counts, item.durationMs)),
	};
}

export type SessionReview = ReturnType<typeof buildSessionReview>;

export const emptySessionReview = (): SessionReview => buildSessionReview([]);
