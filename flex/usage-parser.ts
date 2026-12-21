import { open } from "node:fs/promises";
import { mapConcurrent, projectKey, projectLabel, READ_CONCURRENCY, type SessionFile, type SessionRevision } from "./sessions.ts";
import {
	ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE, addCount, addTotals, addUsage, emptyCount, emptyTotals,
	entryKind, entryTimestamp, entryUsage, isSummaryEntry, messageOf, sessionHeader, timestampValue, usageCost, usageTotal,
	type SessionHeader, type UsageCount, type UsageTotals,
} from "../session.ts";
import { dateKey } from "../format.ts";
import { isRecord } from "../util.ts";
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

const COUNT_KEYS = ["total", "cost", "messages"] as const;
const TOTAL_KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total", "cost", "messages"] as const;

const isUsageCountRecord = (value: unknown): value is UsageCount => {
	if (!isRecord(value)) return false;
	for (const key of COUNT_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
const isUsageTotalsRecord = (value: unknown): value is UsageTotals => {
	if (!isRecord(value)) return false;
	for (const key of TOTAL_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
const isModelMap = (value: unknown): value is Record<string, ModelUsage> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isUsageCountRecord(value[key])) return false;
	return true;
};
const isDayMap = (value: unknown): value is Record<string, Record<string, ModelUsage>> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isModelMap(value[key])) return false;
	return true;
};
const isTotalsMap = (value: unknown): value is Record<string, UsageTotals> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isUsageTotalsRecord(value[key])) return false;
	return true;
};

const pick = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
	Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;

export const isFileRecord = (value: unknown): value is FileRecord => {
	if (!isRecord(value) || typeof value.size !== "number" || typeof value.mtimeMs !== "number") return false;
	if (value.empty === 1) return true;
	if (value.empty !== undefined) return false;
	if (value.project !== undefined && typeof value.project !== "string") return false;
	if (value.projectLabel !== undefined && typeof value.projectLabel !== "string") return false;
	if (!isTotalsMap(value.days)) return false;
	if (value.dayModels !== undefined && !isDayMap(value.dayModels)) return false;
	if (value.dayHours !== undefined && !isDayMap(value.dayHours)) return false;
	if (value.models !== undefined && !isModelMap(value.models)) return false;
	if (value.hours !== undefined && !(Array.isArray(value.hours) && value.hours.every((hour: unknown) => typeof hour === "number"))) return false;
	return isSessionSummary(value.session);
};

const NEEDLE_RE = /"usage":|"toolName":|"toolCall"|"role":"user"|"role":"assistant"|"type":"compaction"|"type":"branch_summary"/;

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

type ParseState = {
	headerPhase: boolean;
	header?: SessionHeader;
	cwd: string;
	since: number;
	currentRun: number;
	days: Record<string, UsageTotals>;
	dayHours: Record<string, Record<number, HourBucket>>;
	dayModels: Record<string, Record<string, ModelUsage>>;
	models: Record<string, ModelUsage>;
	tools: Record<string, SessionToolUsage>;
	stops: Record<string, number>;
	userMessages: number;
	assistantMs: number;
	longestRun: number;
	peakContext: number;
	compactions: number;
	assistantOutput: boolean;
	startedAt: number;
	endedAt: number;
};

export type SessionParseCursor = { size: number; offset: number; state: ParseState };

const createParseState = (): ParseState => ({
	headerPhase: true,
	cwd: "",
	since: Number.NEGATIVE_INFINITY,
	currentRun: 0,
	days: {},
	dayHours: {},
	dayModels: {},
	models: {},
	tools: {},
	stops: {},
	userMessages: 0,
	assistantMs: 0,
	longestRun: 0,
	peakContext: 0,
	compactions: 0,
	assistantOutput: false,
	startedAt: Number.POSITIVE_INFINITY,
	endedAt: Number.NEGATIVE_INFINITY,
});

type Transaction = {
	state: ParseState;
	day: (key: string) => UsageTotals;
	dayHours: (key: string) => Record<number, HourBucket>;
	dayModels: (key: string) => Record<string, ModelUsage>;
	model: (model: string) => ModelUsage;
	tool: (name: string) => SessionToolUsage;
};

const createTransaction = (base: ParseState): Transaction => {
	const state: ParseState = {
		...base,
		days: { ...base.days },
		dayHours: { ...base.dayHours },
		dayModels: { ...base.dayModels },
		models: { ...base.models },
		tools: { ...base.tools },
		stops: { ...base.stops },
	};
	const ownedDays = new Set<string>();
	const ownedDayHours = new Set<string>();
	const ownedDayModels = new Set<string>();
	const ownedModels = new Set<string>();
	const ownedTools = new Set<string>();
	return {
		state,
		day(key) {
			let bucket = state.days[key];
			if (!bucket) {
				bucket = emptyTotals();
				state.days[key] = bucket;
				ownedDays.add(key);
				return bucket;
			}
			if (!ownedDays.has(key)) {
				bucket = { ...bucket };
				state.days[key] = bucket;
				ownedDays.add(key);
			}
			return bucket;
		},
		dayHours(key) {
			const current = state.dayHours[key];
			if (!ownedDayHours.has(key)) {
				const next: Record<number, HourBucket> = {};
				if (current) for (const [hour, bucket] of Object.entries(current)) next[Number(hour)] = { ...bucket };
				state.dayHours[key] = next;
				ownedDayHours.add(key);
				return next;
			}
			if (current) return current;
			const next: Record<number, HourBucket> = {};
			state.dayHours[key] = next;
			return next;
		},
		dayModels(key) {
			const current = state.dayModels[key];
			if (!ownedDayModels.has(key)) {
				const next: Record<string, ModelUsage> = {};
				if (current) for (const [model, bucket] of Object.entries(current)) next[model] = { ...bucket };
				state.dayModels[key] = next;
				ownedDayModels.add(key);
				return next;
			}
			if (current) return current;
			const next: Record<string, ModelUsage> = {};
			state.dayModels[key] = next;
			return next;
		},
		model(name) {
			let bucket = state.models[name];
			if (!bucket) {
				bucket = emptyCount();
				state.models[name] = bucket;
				ownedModels.add(name);
				return bucket;
			}
			if (!ownedModels.has(name)) {
				bucket = { ...bucket };
				state.models[name] = bucket;
				ownedModels.add(name);
			}
			return bucket;
		},
		tool(name) {
			let tool = state.tools[name];
			if (!tool) {
				tool = { calls: 0, errors: 0, durationMs: 0 };
				state.tools[name] = tool;
				ownedTools.add(name);
				return tool;
			}
			if (!ownedTools.has(name)) {
				tool = { ...tool };
				state.tools[name] = tool;
				ownedTools.add(name);
			}
			return tool;
		},
	};
};

const applyHeader = (state: ParseState, header: SessionHeader): void => {
	state.header = header;
	state.cwd = header.cwd ?? "";
	const forkedAt = header.parentSession ? timestampValue(header.timestamp) : Number.NaN;
	state.since = Number.isFinite(forkedAt) ? forkedAt : Number.NEGATIVE_INFINITY;
	const headerTime = timestampValue(header.timestamp);
	const validHeader = Number.isFinite(headerTime) && headerTime >= state.since ? headerTime : undefined;
	if (validHeader !== undefined) {
		state.startedAt = validHeader;
		state.endedAt = validHeader;
	}
	state.headerPhase = false;
};

const applyEntryLine = (tx: Transaction, rawLine: string, since: number): void => {
	if (!NEEDLE_RE.test(rawLine)) return;
	const entry = parseJson(rawLine);
	if (!isRecord(entry) || entryKind(entry) === "session") return;
	const time = entryTimestamp(entry);
	if (!Number.isFinite(time) || time < since) return;
	const state = tx.state;
	state.startedAt = Math.min(state.startedAt, time);
	state.endedAt = Math.max(state.endedAt, time);
	if (isSummaryEntry(entry)) state.compactions++;
	const message = messageOf(entry);
	if (message?.role === USER_ROLE) {
		state.userMessages++;
		state.currentRun = 0;
	} else if (message?.role === ASSISTANT_ROLE) {
		state.currentRun++;
		state.longestRun = Math.max(state.longestRun, state.currentRun);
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
					tx.tool(typeof item.name === "string" && item.name ? item.name : "unknown").calls++;
				}
			}
		}
	} else if (message?.role === TOOL_RESULT_ROLE) {
		const tool = tx.tool(typeof message.toolName === "string" && message.toolName ? message.toolName : "unknown");
		tool.errors += message.isError === true ? 1 : 0;
		tool.durationMs += validDuration(message.durationMs) ?? 0;
	}
	const found = entryUsage(entry);
	if (!found) return;
	const date = new Date(time);
	const key = dateKey(date);
	addUsage(tx.day(key), found.usage, found.turn);
	const count: UsageCount = { total: usageTotal(found.usage), cost: usageCost(found.usage), messages: found.turn ? 1 : 0 };
	addCount(tx.dayHours(key)[date.getHours()] ??= emptyCount(), count);
	addCount(tx.dayModels(key)[found.model] ??= emptyCount(), count);
	addCount(tx.model(found.model), count);
};

const processCompleteLine = (tx: Transaction, rawLine: string): void => {
	if (tx.state.headerPhase) {
		const trimmed = rawLine.replace(/^\uFEFF/, "").trim();
		if (!trimmed) return;
		const header = sessionHeader(parseJson(trimmed));
		if (header) {
			applyHeader(tx.state, header);
			return;
		}
		tx.state.headerPhase = false;
	}
	applyEntryLine(tx, rawLine, tx.state.since);
};

const parsedFromState = (state: ParseState) => ({
	id: state.header?.id ?? "",
	project: projectKey(state.cwd),
	projectLabel: projectLabel(state.cwd),
	...(Number.isFinite(state.startedAt) ? { startedAt: state.startedAt } : {}),
	...(Number.isFinite(state.endedAt) ? { endedAt: state.endedAt } : {}),
	days: state.days,
	dayHours: state.dayHours,
	dayModels: state.dayModels,
	models: state.models,
	tools: state.tools,
	stops: state.stops,
	userMessages: state.userMessages,
	assistantMs: state.assistantMs,
	longestRun: state.longestRun,
	peakContext: state.peakContext,
	compactions: state.compactions,
	assistantOutput: state.assistantOutput,
});

export type ParsedSession = ReturnType<typeof parsedFromState>;

const parsedWithTail = (state: ParseState, rawLine: string): ParsedSession => {
	const tx = createTransaction(state);
	if (state.headerPhase) {
		const trimmed = rawLine.replace(/^\uFEFF/, "").trim();
		if (trimmed) {
			const header = sessionHeader(parseJson(trimmed));
			if (header) {
				applyHeader(tx.state, header);
				return parsedFromState(tx.state);
			}
			tx.state.headerPhase = false;
			applyEntryLine(tx, rawLine, tx.state.since);
		}
		return parsedFromState(tx.state);
	}
	applyEntryLine(tx, rawLine, tx.state.since);
	return parsedFromState(tx.state);
};

export function parseSessionBuffer(buf: Buffer): ParsedSession {
	const tx = createTransaction(createParseState());
	let start = 0;
	while (start < buf.length) {
		const newline = buf.indexOf(0x0a, start);
		if (newline < 0) break;
		processCompleteLine(tx, buf.toString("utf8", start, newline));
		start = newline + 1;
	}
	if (start < buf.length) return parsedWithTail(tx.state, buf.toString("utf8", start));
	return parsedFromState(tx.state);
}

export async function parseSessionFile(file: SessionFile, cursor?: SessionParseCursor): Promise<{ parsed?: ParsedSession; cursor?: SessionParseCursor }> {
	let base = createParseState();
	let startOffset = 0;
	if (cursor !== undefined && file.size > cursor.size && cursor.offset <= file.size) {
		base = cursor.state;
		startOffset = cursor.offset;
	}
	try {
		const handle = await open(file.path, "r");
		try {
			const tx = createTransaction(base);
			let pending: Buffer[] = [];
			let position = startOffset;
			let lastComplete = startOffset;
			const chunkBuffer = Buffer.allocUnsafe(64 * 1024);
			while (true) {
				const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, position);
				if (bytesRead <= 0) break;
				const chunkStart = position;
				position += bytesRead;
				const chunk = chunkBuffer.subarray(0, bytesRead);
				let start = 0;
				while (start < bytesRead) {
					const newline = chunk.indexOf(0x0a, start);
					if (newline < 0) break;
					const piece = chunk.subarray(start, newline);
					if (pending.length > 0) {
						pending.push(piece);
						const line = Buffer.concat(pending);
						pending = [];
						processCompleteLine(tx, line.toString("utf8"));
					} else {
						processCompleteLine(tx, piece.toString("utf8"));
					}
					start = newline + 1;
					lastComplete = chunkStart + start;
				}
				if (start < bytesRead) pending.push(Buffer.from(chunk.subarray(start)));
			}
			const tail = pending.length > 0 ? Buffer.concat(pending).toString("utf8") : "";
			const parsed = tail.length > 0 ? parsedWithTail(tx.state, tail) : parsedFromState(tx.state);
			return { parsed, cursor: { size: position, offset: lastComplete, state: tx.state } };
		} finally {
			await handle.close().catch(() => {});
		}
	} catch {
		return {};
	}
}

export const parseFilesLocal = (files: readonly SessionFile[]) =>
	mapConcurrent(files, READ_CONCURRENCY, async (file) => ({ file, parsed: (await parseSessionFile(file)).parsed }));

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
