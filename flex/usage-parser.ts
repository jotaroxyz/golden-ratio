import { readFile } from "node:fs/promises";
import { mapConcurrent, projectKey, projectLabel, READ_CONCURRENCY, sessionBufferHeader, type SessionFile, type SessionRevision } from "./sessions.ts";
import { addCount, addUsage, emptyCount, emptyTotals, entryUsage, isUsageCount, isUsageTotals, usageCost, usageTotal, type UsageCount, type UsageTotals } from "./totals.ts";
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

export function isFileRecord(value: unknown): value is FileRecord {
	if (!isRecord(value) || typeof value.size !== "number" || typeof value.mtimeMs !== "number") return false;
	if (value.empty === 1) return true;
	return value.empty === undefined
		&& ["project", "projectLabel"].every((key) => value[key] === undefined || typeof value[key] === "string")
		&& isRecordOf(value.days, isUsageTotals)
		&& (value.dayModels === undefined || isRecordOf(value.dayModels, isModelMap))
		&& (value.dayHours === undefined || isRecordOf(value.dayHours, isModelMap))
		&& (value.models === undefined || isModelMap(value.models))
		&& (value.hours === undefined || (Array.isArray(value.hours) && value.hours.every((hour: unknown) => typeof hour === "number")))
		&& isSessionSummary(value.session);
}

export type ParsedSession = {
	id: string;
	project: string;
	projectLabel: string;
	startedAt?: number;
	endedAt?: number;
	days: Record<string, UsageTotals>;
	dayHours: Record<string, Record<number, HourBucket>>;
	dayModels: Record<string, Record<string, ModelUsage>>;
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

const USAGE_NEEDLE = Buffer.from('"usage":');
const TOOL_RESULT_NEEDLE = Buffer.from('"toolName":');
const TOOL_CALL_NEEDLE = Buffer.from('"toolCall"');
const USER_NEEDLE = Buffer.from('"role":"user"');
const ASSISTANT_NEEDLE = Buffer.from('"role":"assistant"');
const COMPACTION_NEEDLE = Buffer.from('"type":"compaction"');
const BRANCH_NEEDLE = Buffer.from('"type":"branch_summary"');
const INTEREST_NEEDLES = [
	USAGE_NEEDLE, TOOL_RESULT_NEEDLE, TOOL_CALL_NEEDLE, USER_NEEDLE, ASSISTANT_NEEDLE, COMPACTION_NEEDLE, BRANCH_NEEDLE,
];
const tokenCount = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const parseJson = (line: string): unknown => {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
};

export const addModelMap = (target: Record<string, ModelUsage>, source: Record<string, ModelUsage> | undefined): void => {
	if (!source) return;
	for (const [name, usage] of Object.entries(source)) {
		addCount((target[name] ??= emptyCount()), usage);
	}
};

export function parseSessionBuffer(buf: Buffer): ParsedSession {
	const { header, entriesStart, forkedAt } = sessionBufferHeader(buf);
	const cwd = header?.cwd ?? "";
	const since = forkedAt ?? Number.NEGATIVE_INFINITY;
	const days: Record<string, UsageTotals> = {};
	const dayHours: Record<string, Record<number, HourBucket>> = {};
	const dayModels: Record<string, Record<string, ModelUsage>> = {};
	const models: Record<string, ModelUsage> = {};
	const tools: Record<string, SessionToolUsage> = {};
	const stops: Record<string, number> = {};
	let userMessages = 0;
	let assistantMs = 0;
	let longestRun = 0;
	let currentRun = 0;
	let peakContext = 0;
	let compactions = 0;
	let assistantOutput = false;
	let startedAt = Number.POSITIVE_INFINITY;
	let endedAt = Number.NEGATIVE_INFINITY;
	const noteTime = (time: number): boolean => {
		if (!Number.isFinite(time) || time < since) return false;
		if (time < startedAt) startedAt = time;
		if (time > endedAt) endedAt = time;
		return true;
	};
	const headerTime = header?.timestamp ? Date.parse(header.timestamp) : Number.NaN;
	noteTime(headerTime);

	const lineStarts = new Set<number>();
	for (const needle of INTEREST_NEEDLES) {
		let pos = entriesStart;
		while (pos < buf.length) {
			const hit = buf.indexOf(needle, pos);
			if (hit < 0) break;
			let lineEnd = buf.indexOf(0x0a, hit);
			if (lineEnd < 0) lineEnd = buf.length;
			const lineStart = buf.lastIndexOf(0x0a, hit) + 1;
			if (lineStart >= entriesStart) lineStarts.add(lineStart);
			pos = lineEnd + 1;
		}
	}

	for (const lineStart of [...lineStarts].sort((a, b) => a - b)) {
		const lineEnd = buf.indexOf(0x0a, lineStart);
		const end = lineEnd < 0 ? buf.length : lineEnd;
		const entry = parseJson(buf.subarray(lineStart, end).toString("utf8"));
		if (!isRecord(entry) || entry.type === "session") continue;
		if (!noteTime(Date.parse(String(entry.timestamp)))) continue;
		if (entry.type === "compaction" || entry.type === "branch_summary") compactions++;

		if (entry.type === "message" && isRecord(entry.message)) {
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
				currentRun = 0;
			} else if (message.role === "assistant") {
				currentRun++;
				if (currentRun > longestRun) longestRun = currentRun;
				const duration = Number(message.durationMs);
				if (Number.isFinite(duration) && duration >= 0) assistantMs += duration;
				if (typeof message.stopReason === "string" && message.stopReason) {
					stops[message.stopReason] = (stops[message.stopReason] ?? 0) + 1;
				}
				if (isRecord(message.usage)) {
					const context = tokenCount(message.usage.input) + tokenCount(message.usage.cacheRead) + tokenCount(message.usage.cacheWrite);
					if (context > peakContext) peakContext = context;
				}
				if (typeof message.content === "string" && message.content.trim()) assistantOutput = true;
				else if (Array.isArray(message.content)) {
					for (const item of message.content) {
						if (!isRecord(item)) continue;
						if (item.type === "toolCall") {
							const name = typeof item.name === "string" && item.name ? item.name : "unknown";
							(tools[name] ??= { calls: 0, errors: 0, durationMs: 0 }).calls++;
						} else if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
							assistantOutput = true;
						} else if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
							assistantOutput = true;
						}
					}
				}
			} else if (message.role === "toolResult") {
				const name = typeof message.toolName === "string" && message.toolName ? message.toolName : "unknown";
				const tool = (tools[name] ??= { calls: 0, errors: 0, durationMs: 0 });
				if (message.isError === true) tool.errors++;
				const duration = Number(message.durationMs);
				if (Number.isFinite(duration) && duration >= 0) tool.durationMs += duration;
			}
		}

		const found = entryUsage(entry);
		if (!found) continue;
		const time = Date.parse(String(entry.timestamp));
		const date = new Date(time);
		const key = dateKey(date);
		addUsage((days[key] ??= emptyTotals()), found.usage, found.turn);
		const count: UsageCount = { total: usageTotal(found.usage), cost: usageCost(found.usage), messages: found.turn ? 1 : 0 };
		const byHour = (dayHours[key] ??= {});
		addCount((byHour[date.getHours()] ??= emptyCount()), count);
		const byModel = (dayModels[key] ??= {});
		addCount((byModel[found.model] ??= emptyCount()), count);
		addCount((models[found.model] ??= emptyCount()), count);
	}
	return {
		id: header?.id ?? "",
		project: projectKey(cwd),
		projectLabel: projectLabel(cwd),
		...(Number.isFinite(startedAt) ? { startedAt } : {}),
		...(Number.isFinite(endedAt) ? { endedAt } : {}),
		days,
		dayHours,
		dayModels,
		models,
		tools,
		userMessages,
		assistantMs,
		longestRun,
		peakContext,
		compactions,
		assistantOutput,
		stops,
	};
}

export const parseSession = (text: string): ParsedSession => parseSessionBuffer(Buffer.from(text, "utf8"));

export const parseFilesLocal = (
	files: readonly SessionFile[],
): Promise<Array<{ file: SessionFile; parsed: ParsedSession | undefined }>> =>
	mapConcurrent(files, READ_CONCURRENCY, async (file) => {
		try {
			return { file, parsed: parseSessionBuffer(await readFile(file.path)) };
		} catch {
			return { file, parsed: undefined };
		}
	});

export const toFileRecord = (file: SessionFile, parsed: ParsedSession, cutoff30d: string): FileRecord => {
	if (Object.keys(parsed.days).length === 0) return { size: file.size, mtimeMs: file.mtimeMs, empty: 1 };
	const totals = emptyTotals();
	for (const bucket of Object.values(parsed.days)) {
		totals.input += bucket.input;
		totals.output += bucket.output;
		totals.cacheRead += bucket.cacheRead;
		totals.cacheWrite += bucket.cacheWrite;
		totals.reasoning += bucket.reasoning;
		addCount(totals, bucket);
	}
	const startedAt = parsed.startedAt ?? file.mtimeMs;
	const session: SessionSummary = {
		id: parsed.id || file.path,
		project: parsed.project || "unknown",
		label: parsed.projectLabel || parsed.project || "unknown",
		startedAt,
		endedAt: parsed.endedAt ?? startedAt,
		totals,
		models: parsed.models,
		tools: parsed.tools,
		userMessages: parsed.userMessages,
		assistantMs: parsed.assistantMs,
		longestRun: parsed.longestRun,
		peakContext: parsed.peakContext,
		compactions: parsed.compactions,
		assistantOutput: parsed.assistantOutput,
		stops: parsed.stops,
		activeDays: Object.keys(parsed.days).length,
	};
	const dayModels: Record<string, Record<string, ModelUsage>> = {};
	const olderModels: Record<string, ModelUsage> = {};
	let hasDayModels = false;
	let hasOlderModels = false;
	for (const [day, dm] of Object.entries(parsed.dayModels)) {
		if (day >= cutoff30d) {
			dayModels[day] = dm;
			hasDayModels = true;
		} else {
			addModelMap(olderModels, dm);
			hasOlderModels = true;
		}
	}
	const dayHours: Record<string, Record<number, HourBucket>> = {};
	const olderHours = new Array<number>(24).fill(0);
	let hasDayHours = false;
	let hasOlderHours = false;
	for (const [day, dh] of Object.entries(parsed.dayHours)) {
		if (day >= cutoff30d) {
			dayHours[day] = dh;
			hasDayHours = true;
		} else {
			for (const [hKey, hb] of Object.entries(dh)) {
				const h = Number(hKey);
				if (h >= 0 && h < 24 && hb.total > 0) {
					olderHours[h] = (olderHours[h] ?? 0) + hb.total;
					hasOlderHours = true;
				}
			}
		}
	}
	return {
		size: file.size,
		mtimeMs: file.mtimeMs,
		...(parsed.project ? { project: parsed.project, projectLabel: parsed.projectLabel } : {}),
		days: parsed.days,
		...(hasDayHours ? { dayHours } : {}),
		...(hasDayModels ? { dayModels } : {}),
		...(hasOlderModels ? { models: olderModels } : {}),
		...(hasOlderHours ? { hours: olderHours } : {}),
		session,
	};
};
