import { readFile } from "node:fs/promises";
import { mapConcurrent, projectKey, projectLabel, READ_CONCURRENCY, type SessionFile, type SessionRevision } from "./sessions.ts";
import {
	ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE, addCount, addTotals, addUsage, emptyCount, emptyTotals,
	entryKind, entryTimestamp, entryUsage, isSummaryEntry, isUsageCount, isUsageTotals,
	messageOf, sessionBufferHeader, timestampValue, usageCost, usageTotal,
	type UsageCount, type UsageTotals,
} from "../session.ts";
import { dateKey } from "../format.ts";
import { isRecord, isRecordOf } from "../util.ts";
import { isSessionSummary, type SessionSummary, type SessionToolUsage } from "./session-stats.ts";

export type ModelUsage = UsageCount;
export type HourBucket = UsageCount;

export type FileRecord = SessionRevision & ({ empty: 1; session?: never } | {
	empty?: never;
	project?: string;
	projectLabel?: string;
	days: Record<string, UsageTotals>;
	dayHours?: Record<string, Record<number, HourBucket>>;
	dayModels?: Record<string, Record<string, ModelUsage>>;
	models?: Record<string, ModelUsage>;
	hours?: number[];
	session: SessionSummary;
});

const isModelMap = (value: unknown): value is Record<string, ModelUsage> => isRecordOf(value, isUsageCount);
const pick = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
	Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;

export const isFileRecord = (value: unknown): value is FileRecord =>
	isRecord(value) && typeof value.size === "number" && typeof value.mtimeMs === "number"
	&& (value.empty === 1 || (value.empty === undefined
		&& ["project", "projectLabel"].every((key) => value[key] === undefined || typeof value[key] === "string")
		&& isRecordOf(value.days, isUsageTotals)
		&& (value.dayModels === undefined || isRecordOf(value.dayModels, isModelMap))
		&& (value.dayHours === undefined || isRecordOf(value.dayHours, isModelMap))
		&& (value.models === undefined || isModelMap(value.models))
		&& (value.hours === undefined || (Array.isArray(value.hours) && value.hours.every((hour: unknown) => typeof hour === "number")))
		&& isSessionSummary(value.session)));

const NEEDLES = [
	'"usage":', '"toolName":', '"toolCall"', '"role":"user"', '"role":"assistant"', '"type":"compaction"', '"type":"branch_summary"',
];

const tokenCount = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const validDuration = (value: unknown): number | undefined =>
	Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined;

const parseJson = (line: string): unknown => {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
};

const contentOutput = (content: unknown): boolean => {
	if (typeof content === "string") return Boolean(content.trim());
	if (!Array.isArray(content)) return false;
	return content.some((item) =>
		isRecord(item)
		&& ((item.type === "text" && typeof item.text === "string" && Boolean(item.text.trim()))
			|| (item.type === "thinking" && typeof item.thinking === "string" && Boolean(item.thinking.trim()))));
};

export const addModelMap = (target: Record<string, ModelUsage>, source: Record<string, ModelUsage> | undefined): void => {
	if (source) {
		for (const [name, usage] of Object.entries(source)) addCount((target[name] ??= emptyCount()), usage);
	}
};

export function parseSessionBuffer(buf: Buffer) {
	const { header, entriesStart, forkedAt } = sessionBufferHeader(buf);
	const cwd = header?.cwd ?? "";
	const since = forkedAt ?? Number.NEGATIVE_INFINITY;
	const headerTime = timestampValue(header?.timestamp);
	const validHeader = Number.isFinite(headerTime) && headerTime >= since ? headerTime : undefined;
	let currentRun = 0;
	const state = {
		days: {} as Record<string, UsageTotals>,
		dayHours: {} as Record<string, Record<number, HourBucket>>,
		dayModels: {} as Record<string, Record<string, ModelUsage>>,
		models: {} as Record<string, ModelUsage>,
		tools: {} as Record<string, SessionToolUsage>,
		stops: {} as Record<string, number>,
		userMessages: 0,
		assistantMs: 0,
		longestRun: 0,
		peakContext: 0,
		compactions: 0,
		assistantOutput: false,
		startedAt: validHeader ?? Number.POSITIVE_INFINITY,
		endedAt: validHeader ?? Number.NEGATIVE_INFINITY,
	};
	const toolFor = (name: string): SessionToolUsage => (state.tools[name] ??= { calls: 0, errors: 0, durationMs: 0 });
	for (const rawLine of buf.toString("utf8", entriesStart).split("\n")) {
		if (!NEEDLES.some((needle) => rawLine.includes(needle))) continue;
		const entry = parseJson(rawLine);
		if (!isRecord(entry) || entryKind(entry) === "session") continue;
		const time = entryTimestamp(entry);
		if (!Number.isFinite(time) || time < since) continue;
		state.startedAt = Math.min(state.startedAt, time);
		state.endedAt = Math.max(state.endedAt, time);
		if (isSummaryEntry(entry)) state.compactions++;
		const message = messageOf(entry);
		if (message?.role === USER_ROLE) {
			state.userMessages++;
			currentRun = 0;
		} else if (message?.role === ASSISTANT_ROLE) {
			state.longestRun = Math.max(state.longestRun, ++currentRun);
			state.assistantMs += validDuration(message.durationMs) ?? 0;
			if (typeof message.stopReason === "string" && message.stopReason) {
				state.stops[message.stopReason] = (state.stops[message.stopReason] ?? 0) + 1;
			}
			if (isRecord(message.usage)) {
				state.peakContext = Math.max(
					state.peakContext,
					tokenCount(message.usage.input) + tokenCount(message.usage.cacheRead) + tokenCount(message.usage.cacheWrite),
				);
			}
			state.assistantOutput = state.assistantOutput || contentOutput(message.content);
			if (Array.isArray(message.content)) {
				for (const item of message.content) {
					if (isRecord(item) && item.type === "toolCall") {
						toolFor(typeof item.name === "string" && item.name ? item.name : "unknown").calls++;
					}
				}
			}
		} else if (message?.role === TOOL_RESULT_ROLE) {
			const tool = toolFor(typeof message.toolName === "string" && message.toolName ? message.toolName : "unknown");
			tool.errors += message.isError === true ? 1 : 0;
			tool.durationMs += validDuration(message.durationMs) ?? 0;
		}
		const found = entryUsage(entry);
		if (!found) continue;
		const date = new Date(time);
		const key = dateKey(date);
		addUsage((state.days[key] ??= emptyTotals()), found.usage, found.turn);
		const count: UsageCount = { total: usageTotal(found.usage), cost: usageCost(found.usage), messages: found.turn ? 1 : 0 };
		addCount(((state.dayHours[key] ??= {})[date.getHours()] ??= emptyCount()), count);
		addCount(((state.dayModels[key] ??= {})[found.model] ??= emptyCount()), count);
		addCount((state.models[found.model] ??= emptyCount()), count);
	}
	const { startedAt, endedAt, ...summary } = state;
	return {
		id: header?.id ?? "",
		project: projectKey(cwd),
		projectLabel: projectLabel(cwd),
		...(Number.isFinite(startedAt) ? { startedAt } : {}),
		...(Number.isFinite(endedAt) ? { endedAt } : {}),
		...summary,
	};
}

export type ParsedSession = ReturnType<typeof parseSessionBuffer>;

const summaryOf = (file: SessionFile, parsed: ParsedSession, startedAt: number, totals: UsageTotals): SessionSummary => ({
	id: parsed.id || file.path,
	project: parsed.project || "unknown",
	label: parsed.projectLabel || parsed.project || "unknown",
	startedAt,
	endedAt: parsed.endedAt ?? startedAt,
	totals,
	activeDays: Object.keys(parsed.days).length,
	...pick(parsed, ["models", "tools", "userMessages", "assistantMs", "longestRun", "peakContext", "compactions", "assistantOutput", "stops"]),
});
const parseFile = async (file: SessionFile) => ({ file, parsed: await readFile(file.path).then(parseSessionBuffer).catch(() => undefined) });

export const parseFilesLocal = (files: readonly SessionFile[]) =>
	mapConcurrent(files, READ_CONCURRENCY, parseFile);

export const toFileRecord = (file: SessionFile, parsed: ParsedSession, cutoff30d: string): FileRecord => {
	const totals = emptyTotals();
	for (const bucket of Object.values(parsed.days)) addTotals(totals, bucket);
	const hasToolCalls = Object.values(parsed.tools).some((tool) => tool.calls > 0);
	if (totals.total <= 0 && totals.cost <= 0 && !parsed.assistantOutput && !hasToolCalls) {
		return { size: file.size, mtimeMs: file.mtimeMs, empty: 1 };
	}
	const startedAt = parsed.startedAt ?? file.mtimeMs;
	const session = summaryOf(file, parsed, startedAt, totals);
	const state = {
		dayModels: {} as Record<string, Record<string, ModelUsage>>,
		olderModels: {} as Record<string, ModelUsage>,
		dayHours: {} as Record<string, Record<number, HourBucket>>,
		olderHours: new Array<number>(24).fill(0),
	};

	for (const [day, byModel] of Object.entries(parsed.dayModels)) {
		if (day >= cutoff30d) state.dayModels[day] = byModel;
		else addModelMap(state.olderModels, byModel);
	}
	for (const [day, hours] of Object.entries(parsed.dayHours)) {
		if (day >= cutoff30d) state.dayHours[day] = hours;
		else {
			for (const [hour, bucket] of Object.entries(hours)) {
				if (bucket.total > 0) state.olderHours[Number(hour)] = (state.olderHours[Number(hour)] ?? 0) + bucket.total;
			}
		}
	}
	return {
		size: file.size,
		mtimeMs: file.mtimeMs,
		...(parsed.project ? { project: parsed.project, projectLabel: parsed.projectLabel } : {}),
		days: parsed.days,
		...(Object.keys(state.dayHours).length ? { dayHours: state.dayHours } : {}),
		...(Object.keys(state.dayModels).length ? { dayModels: state.dayModels } : {}),
		...(Object.keys(state.olderModels).length ? { models: state.olderModels } : {}),
		...(state.olderHours.some((total) => total > 0) ? { hours: state.olderHours } : {}),
		session,
	};
};
