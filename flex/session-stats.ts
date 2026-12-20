import { dateKey } from "../format.ts";
import { isRecord, isRecordOf } from "../util.ts";
import { addCount, addTotals, emptyTotals, isUsageCount, isUsageTotals, type UsageCount, type UsageTotals } from "../session.ts";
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

export const SESSION_SCOPES = ["today", "week", "month", "allTime", "last7", "last30", "last90"] as const;
export type SessionScopeId = (typeof SESSION_SCOPES)[number];

export type SessionToolRow = SessionToolUsage & { tool: string };
export type SessionProjectRow = UsageCount & {
	project: string;
	label: string;
	sessions: number;
	toolCalls: number;
	toolErrors: number;
	durationMs: number;
};
export type SessionModelRow = ModelUsage & { model: string; sessions: number };
export type SessionRecord = {
	id: string;
	label: string;
	project: string;
	date: string;
	total: number;
	cost: number;
	messages: number;
	toolCalls: number;
	durationMs: number;
};

export type SessionScopeStats = {
	sessions: number;
	totals: UsageTotals;
	toolCalls: number;
	toolErrors: number;
	toolDurationMs: number;
	assistantMs: number;
	userMessages: number;
	activeMs: number;
	longestRun: number;
	peakContext: number;
	compactions: number;
	tools: SessionToolRow[];
	projects: SessionProjectRow[];
	models: SessionModelRow[];
	stops: { reason: string; count: number }[];
	records: {
		heaviest: SessionRecord | null;
		longest: SessionRecord | null;
		tooliest: SessionRecord | null;
		turniest: SessionRecord | null;
	};
};

export type PanelSessionRow = {
	id: string;
	project: string;
	label: string;
	startedAt: number;
	endedAt: number;
	durationMs: number;
	totals: UsageTotals;
	models: SessionModelRow[];
	tools: SessionToolRow[];
	toolCalls: number;
	toolErrors: number;
	toolDurationMs: number;
	assistantMs: number;
	userMessages: number;
	longestRun: number;
	peakContext: number;
	compactions: number;
	activeDays: number;
	stops: { reason: string; count: number }[];
};

export type SessionReview = { scopes: Record<SessionScopeId, SessionScopeStats>; recent: PanelSessionRow[] };

const TOOL_USAGE_KEYS = ["calls", "errors", "durationMs"] as const;
const SESSION_STRING_KEYS = ["id", "project", "label"] as const;
const SESSION_NUMBER_KEYS = ["startedAt", "endedAt", "userMessages", "assistantMs", "longestRun", "peakContext", "compactions", "activeDays"] as const;

const isToolUsage = (value: unknown): value is SessionToolUsage =>
	isRecord(value) && TOOL_USAGE_KEYS.every((key) => typeof value[key] === "number");

export const isSessionSummary = (value: unknown): value is SessionSummary =>
	isRecord(value)
	&& SESSION_STRING_KEYS.every((key) => typeof value[key] === "string")
	&& SESSION_NUMBER_KEYS
		.every((key) => typeof value[key] === "number")
	&& typeof value.assistantOutput === "boolean"
	&& isUsageTotals(value.totals)
	&& isRecordOf(value.models, isUsageCount)
	&& isRecordOf(value.tools, isToolUsage)
	&& isRecordOf(value.stops, (count): count is number => typeof count === "number");

const summarizeTools = (tools: Record<string, SessionToolUsage>): SessionToolUsage => {
	const sum: SessionToolUsage = { calls: 0, errors: 0, durationMs: 0 };
	for (const tool of Object.values(tools)) {
		sum.calls += tool.calls;
		sum.errors += tool.errors;
		sum.durationMs += tool.durationMs;
	}
	return sum;
};

const sortTools = (tools: Record<string, SessionToolUsage>): SessionToolRow[] =>
	Object.entries(tools)
		.map(([tool, usage]) => ({ tool, ...usage }))
		.sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs || a.tool.localeCompare(b.tool));

const sortStops = (stops: Record<string, number>): { reason: string; count: number }[] =>
	Object.entries(stops)
		.map(([reason, count]) => ({ reason, count }))
		.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

/** A session only counts in the review when it produced something: spend, a tool call, or actual assistant output. */
const isMeaningfulSession = (session: SessionSummary): boolean =>
	session.totals.total > 0
	|| session.totals.cost > 0
	|| Object.values(session.tools).some((tool) => tool.calls > 0)
	|| session.assistantOutput;

const recordOf = (session: SessionSummary, tools: SessionToolUsage): SessionRecord => ({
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

function aggregateScope(sessions: readonly SessionSummary[]): SessionScopeStats {
	const totals = emptyTotals();
	const tools: Record<string, SessionToolUsage> = {};
	const projects: Record<string, SessionProjectRow> = {};
	const models: Record<string, SessionModelRow> = {};
	const stops: Record<string, number> = {};
	let toolCalls = 0;
	let toolErrors = 0;
	let toolDurationMs = 0;
	let assistantMs = 0;
	let userMessages = 0;
	let activeMs = 0;
	let longestRun = 0;
	let peakContext = 0;
	let compactions = 0;
	let heaviest: SessionRecord | null = null;
	let longest: SessionRecord | null = null;
	let tooliest: SessionRecord | null = null;
	let turniest: SessionRecord | null = null;

	for (const session of sessions) {
		const counts = summarizeTools(session.tools);
		addTotals(totals, session.totals);
		toolCalls += counts.calls;
		toolErrors += counts.errors;
		toolDurationMs += counts.durationMs;
		assistantMs += session.assistantMs;
		userMessages += session.userMessages;
		longestRun = Math.max(longestRun, session.longestRun);
		peakContext = Math.max(peakContext, session.peakContext);
		compactions += session.compactions;
		const durationMs = Math.max(0, session.endedAt - session.startedAt);
		activeMs += durationMs;
		for (const [tool, usage] of Object.entries(session.tools)) {
			const row = (tools[tool] ??= { calls: 0, errors: 0, durationMs: 0 });
			row.calls += usage.calls;
			row.errors += usage.errors;
			row.durationMs += usage.durationMs;
		}
		const projectKeyValue = session.project || "unknown";
		const label = session.label || projectKeyValue;
		const project = (projects[projectKeyValue] ??= {
			project: projectKeyValue, label, sessions: 0, total: 0, cost: 0, messages: 0,
			toolCalls: 0, toolErrors: 0, durationMs: 0,
		});
		project.label = label;
		project.sessions++;
		addCount(project, session.totals);
		project.toolCalls += counts.calls;
		project.toolErrors += counts.errors;
		project.durationMs += durationMs;
		for (const [model, usage] of Object.entries(session.models)) {
			const row = (models[model] ??= { model, sessions: 0, total: 0, cost: 0, messages: 0 });
			row.sessions++;
			row.total += usage.total;
			row.cost += usage.cost;
			row.messages += usage.messages;
		}
		for (const [reason, count] of Object.entries(session.stops)) {
			stops[reason] = (stops[reason] ?? 0) + count;
		}
		const record = recordOf(session, counts);
		if (!heaviest || record.total > heaviest.total) heaviest = record;
		if (!longest || record.durationMs > longest.durationMs) longest = record;
		if (!tooliest || record.toolCalls > tooliest.toolCalls) tooliest = record;
		if (!turniest || record.messages > turniest.messages) turniest = record;
	}

	return {
		sessions: sessions.length,
		totals,
		toolCalls,
		toolErrors,
		toolDurationMs,
		assistantMs,
		userMessages,
		activeMs,
		longestRun,
		peakContext,
		compactions,
		tools: sortTools(tools),
		projects: Object.values(projects).sort((a, b) => b.total - a.total || b.sessions - a.sessions || a.label.localeCompare(b.label)),
		models: Object.values(models).sort((a, b) => b.total - a.total || b.messages - a.messages || a.model.localeCompare(b.model)),
		stops: sortStops(stops),
		records: { heaviest, longest, tooliest, turniest },
	};
}

const toPanelRow = (session: SessionSummary): PanelSessionRow => {
	const counts = summarizeTools(session.tools);
	const project = session.project || "unknown";
	return {
		id: session.id,
		project,
		label: session.label || project,
		startedAt: session.startedAt,
		endedAt: session.endedAt,
		durationMs: Math.max(0, session.endedAt - session.startedAt),
		totals: session.totals,
		models: Object.entries(session.models)
			.map(([model, usage]) => ({ model, sessions: 1, ...usage }))
			.sort((a, b) => b.total - a.total || a.model.localeCompare(b.model)),
		tools: sortTools(session.tools),
		toolCalls: counts.calls,
		toolErrors: counts.errors,
		toolDurationMs: counts.durationMs,
		assistantMs: session.assistantMs,
		userMessages: session.userMessages,
		longestRun: session.longestRun,
		peakContext: session.peakContext,
		compactions: session.compactions,
		activeDays: session.activeDays,
		stops: sortStops(session.stops),
	};
};

export function buildSessionReview(sessions: readonly SessionSummary[], now = new Date()): SessionReview {
	const sorted = sessions
		.filter((session) => isMeaningfulSession(session) && Number.isFinite(session.startedAt) && Number.isFinite(session.endedAt))
		.sort((a, b) => b.endedAt - a.endedAt || b.startedAt - a.startedAt || a.id.localeCompare(b.id));
	const dayStart = (daysAgo: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
	const today = dayStart(0);
	const week = dayStart(6);
	const month = dayStart(29);
	return {
		scopes: {
			today: aggregateScope(sorted.filter((session) => session.endedAt >= today)),
			week: aggregateScope(sorted.filter((session) => session.endedAt >= week)),
			month: aggregateScope(sorted.filter((session) => session.endedAt >= month)),
			allTime: aggregateScope(sorted),
			last7: aggregateScope(sorted.slice(0, 7)),
			last30: aggregateScope(sorted.slice(0, 30)),
			last90: aggregateScope(sorted.slice(0, 90)),
		},
		recent: sorted.slice(0, 20).map(toPanelRow),
	};
}

export const emptySessionReview = (): SessionReview => buildSessionReview([]);
