import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { projectKey, projectLabel, type SessionFile, type SessionRevision } from "./sessions.ts";
import {
	ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE, addCount, addTotals, addUsage, emptyCount, emptyTotals,
	entryKind, entryTimestamp, entryUsage, isSummaryEntry, messageOf, sessionHeader, timestampValue,
	type SessionHeader, type UsageCount, type UsageTotals,
} from "../session.ts";
import { dateKey } from "../format.ts";
import { isRecord } from "../util.ts";
import { hasSessionActivity, isSessionSummary, type SessionSummary, type SessionToolUsage } from "./session-stats.ts";

export type ModelUsage = UsageCount;
export type HourBucket = UsageCount;
export type UsageEvent = { time: number; model: string; totals: UsageTotals };

export type FileRecord = SessionRevision & { localDay?: string } & (
	| { empty: 1; session?: never; events?: never; days?: never }
	| {
		empty?: never;
		project?: string;
		projectLabel?: string;
		events?: UsageEvent[];
		activityTimes?: number[];
		/** Legacy already-localized buckets accepted from direct callers; caches store raw events. */
		days?: Record<string, UsageTotals>;
		dayHours?: Record<string, Record<number, HourBucket>>;
		dayModels?: Record<string, Record<string, ModelUsage>>;
		models?: Record<string, ModelUsage>;
		hours?: number[];
		session: SessionSummary;
	}
);

const COUNT_KEYS = ["total", "cost", "messages"] as const;
const TOTAL_KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total", "cost", "messages"] as const;
export const FUTURE_TOLERANCE_MS = 5 * 60_000;

const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const copyRecord = <T>(record: Record<string, T>): Record<string, T> => {
	const copy = emptyRecord<T>();
	for (const [key, value] of Object.entries(record)) copy[key] = value;
	return copy;
};
const plainRecord = <T>(record: Record<string, T>): Record<string, T> =>
	Object.fromEntries(Object.entries(record));
const plainNestedRecord = <T>(record: Record<string, Record<string, T>>): Record<string, Record<string, T>> =>
	Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, plainRecord(nested)]));
const plainHourMap = (record: Map<string, Map<number, HourBucket>>): Record<string, Record<number, HourBucket>> =>
	Object.fromEntries([...record].map(([key, hours]) => [key, Object.fromEntries(hours)]));

const isUsageTotalsRecord = (value: unknown): value is UsageTotals => {
	if (!isRecord(value)) return false;
	for (const key of TOTAL_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
const isUsageCountRecord = (value: unknown): value is UsageCount => {
	if (!isRecord(value)) return false;
	for (const key of COUNT_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
const isModelMap = (value: unknown): value is Record<string, ModelUsage> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isUsageCountRecord(value[key])) return false;
	return true;
};
const isTotalsMap = (value: unknown): value is Record<string, UsageTotals> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isUsageTotalsRecord(value[key])) return false;
	return true;
};
const isDayModelMap = (value: unknown): value is Record<string, Record<string, ModelUsage>> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isModelMap(value[key])) return false;
	return true;
};
const isDayHourMap = (value: unknown): value is Record<string, Record<number, HourBucket>> => {
	if (!isRecord(value)) return false;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const bucket = value[key];
		if (!isRecord(bucket)) return false;
		for (const hour in bucket) if (Object.hasOwn(bucket, hour) && !isUsageCountRecord(bucket[hour])) return false;
	}
	return true;
};
const isUsageEvent = (value: unknown): value is UsageEvent =>
	isRecord(value)
	&& typeof value.time === "number"
	&& Number.isFinite(value.time)
	&& typeof value.model === "string"
	&& isUsageTotalsRecord(value.totals);

const pick = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
	Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;

const revisionFields = (file: SessionRevision): SessionRevision => ({
	size: file.size,
	mtimeMs: file.mtimeMs,
	...(file.ctimeMs !== undefined ? { ctimeMs: file.ctimeMs } : {}),
	...(file.dev !== undefined ? { dev: file.dev } : {}),
	...(file.ino !== undefined ? { ino: file.ino } : {}),
});

export const isFileRecord = (value: unknown): value is FileRecord => {
	if (!isRecord(value) || typeof value.size !== "number" || typeof value.mtimeMs !== "number") return false;
	for (const key of ["ctimeMs", "dev", "ino"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "number") return false;
	}
	if (value.localDay !== undefined && typeof value.localDay !== "string") return false;
	if (value.empty === 1) return true;
	if (value.empty !== undefined) return false;
	if (value.project !== undefined && typeof value.project !== "string") return false;
	if (value.projectLabel !== undefined && typeof value.projectLabel !== "string") return false;
	if (value.activityTimes !== undefined && (!Array.isArray(value.activityTimes) || !value.activityTimes.every((time) => typeof time === "number" && Number.isFinite(time)))) return false;
	if (value.events !== undefined && (!Array.isArray(value.events) || !value.events.every(isUsageEvent))) return false;
	if (value.days !== undefined && !isTotalsMap(value.days)) return false;
	if (value.dayModels !== undefined && !isDayModelMap(value.dayModels)) return false;
	if (value.dayHours !== undefined && !isDayHourMap(value.dayHours)) return false;
	if (value.models !== undefined && !isModelMap(value.models)) return false;
	if (value.hours !== undefined && (!Array.isArray(value.hours) || !value.hours.every((hour: unknown) => typeof hour === "number"))) return false;
	if (value.events === undefined && value.days === undefined) return false;
	return isSessionSummary(value.session);
};

const NEEDLE_RE = /"usage"\s*:\s*|"toolName"\s*:\s*|"toolCall"|"role"\s*:\s*"(?:user|assistant)"|"type"\s*:\s*"(?:compaction|branch_summary)"/;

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
	if (!source) return;
	for (const [name, usage] of Object.entries(source)) {
		let row = Object.hasOwn(target, name) ? target[name] : undefined;
		if (!row) {
			row = emptyCount();
			Object.defineProperty(target, name, { value: row, enumerable: true, configurable: true, writable: true });
		}
		addCount(row, usage);
	}
};

export type LocalizedUsage = {
	days: Record<string, UsageTotals>;
	dayHours: Record<string, Record<number, HourBucket>>;
	dayModels: Record<string, Record<string, ModelUsage>>;
	models: Record<string, ModelUsage>;
};

/** Local calendar day for a timestamp, rejecting dates after the reader's local today. */
export const validLocalDate = (time: number, now = Date.now()): string | undefined => {
	if (!Number.isFinite(time)) return undefined;
	const key = dateKey(new Date(time));
	return key <= dateKey(new Date(now)) ? key : undefined;
};

/** Future timestamps are accepted through the end of the current local day, then rejected. */
const endOfLocalDay = (now = Date.now()): number => {
	const date = new Date(now);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
};

/** Localize raw usage timestamps into the reader's local calendar at read time. */
export const localizeUsageEvents = (events: readonly UsageEvent[], now = Date.now()): LocalizedUsage => {
	const days = emptyRecord<UsageTotals>();
	const dayHours = new Map<string, Map<number, HourBucket>>();
	const dayModels = emptyRecord<Record<string, ModelUsage>>();
	const models = emptyRecord<ModelUsage>();
	for (const event of events) {
		const key = validLocalDate(event.time, now);
		if (!key) continue;
		const date = new Date(event.time);
		addTotals((days[key] ??= emptyTotals()), event.totals);
		if (event.totals.total > 0 || event.totals.cost > 0 || event.totals.messages > 0) {
			const count: UsageCount = { total: event.totals.total, cost: event.totals.cost, messages: event.totals.messages };
			let hours = dayHours.get(key);
			if (!hours) {
				hours = new Map<number, HourBucket>();
				dayHours.set(key, hours);
			}
			const hour = date.getHours();
			let hourBucket = hours.get(hour);
			if (!hourBucket) hours.set(hour, hourBucket = emptyCount());
			addCount(hourBucket, count);
			const dayModel = (dayModels[key] ??= emptyRecord<ModelUsage>());
			addCount((dayModel[event.model] ??= emptyCount()), count);
			addCount((models[event.model] ??= emptyCount()), count);
		}
	}
	return {
		days: plainRecord(days),
		dayHours: plainHourMap(dayHours),
		dayModels: plainNestedRecord(dayModels),
		models: plainRecord(models),
	};
};

type ForkOrigin = { signatures: ReadonlySet<string>; ids: ReadonlySet<string> };

type ParseState = {
	headerPhase: boolean;
	header?: SessionHeader;
	cwd: string;
	since: number;
	forkOrigin?: ForkOrigin;
	maxTime: number;
	currentRun: number;
	events: UsageEvent[];
	activityTimes: number[];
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

type CursorAnchor = {
	prefixHash: string;
};

export type SessionParseCursor = {
	size: number;
	offset: number;
	state: ParseState;
	anchor?: CursorAnchor;
	mtimeMs?: number;
	ctimeMs?: number;
	dev?: number;
	ino?: number;
};

const createParseState = (maxTime: number, forkOrigin?: ForkOrigin): ParseState => ({
	headerPhase: true,
	cwd: "",
	since: Number.NEGATIVE_INFINITY,
	...(forkOrigin ? { forkOrigin } : {}),
	maxTime,
	currentRun: 0,
	events: [],
	activityTimes: [],
	tools: emptyRecord<SessionToolUsage>(),
	stops: emptyRecord<number>(),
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
	tool: (name: string) => SessionToolUsage;
};

const createTransaction = (base: ParseState, maxTime = base.maxTime): Transaction => {
	const tools = emptyRecord<SessionToolUsage>();
	for (const [name, usage] of Object.entries(base.tools)) tools[name] = { ...usage };
	const state: ParseState = {
		...base,
		maxTime,
		events: [...base.events],
		activityTimes: [...base.activityTimes],
		tools,
		stops: copyRecord(base.stops),
	};
	return {
		state,
		tool(name) {
			return (state.tools[name] ??= { calls: 0, errors: 0, durationMs: 0 });
		},
	};
};

const applyHeader = (state: ParseState, header: SessionHeader): void => {
	state.header = header;
	state.cwd = header.cwd ?? "";
	const headerTime = timestampValue(header.timestamp);
	const validHeader = Number.isFinite(headerTime) && headerTime < state.maxTime ? headerTime : undefined;
	state.since = header.parentSession && validHeader !== undefined ? validHeader : Number.NEGATIVE_INFINITY;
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
	if (!Number.isFinite(time) || time >= tx.state.maxTime) return;
	const forkOrigin = tx.state.forkOrigin;
	if (forkOrigin) {
		if (forkOrigin.signatures.has(JSON.stringify(entry))) return;
		const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
		if ((id === undefined || forkOrigin.ids.has(id)) && time < since) return;
	} else if (time < since) {
		return;
	}
	const state = tx.state;
	state.startedAt = Math.min(state.startedAt, time);
	state.endedAt = Math.max(state.endedAt, time);
	if (isSummaryEntry(entry)) state.compactions++;
	const message = messageOf(entry);
	if (message?.role === USER_ROLE) {
		state.userMessages++;
		state.currentRun = 0;
	} else if (message?.role === ASSISTANT_ROLE) {
		state.activityTimes.push(time);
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
	const totals = emptyTotals();
	addUsage(totals, found.usage, found.turn);
	state.events.push({ time, model: found.model, totals });
};

type HeaderCandidate = { kind: "skip" } | { kind: "header"; header: SessionHeader } | { kind: "other" };

const headerCandidate = (rawLine: string): HeaderCandidate => {
	const trimmed = rawLine.replace(/^\uFEFF/, "").trim();
	if (!trimmed) return { kind: "skip" };
	const value = parseJson(trimmed);
	if (value === undefined) return { kind: "skip" };
	const header = sessionHeader(value);
	return header ? { kind: "header", header } : { kind: "other" };
};

const processCompleteLine = (tx: Transaction, rawLine: string): void => {
	if (tx.state.headerPhase) {
		const candidate = headerCandidate(rawLine);
		if (candidate.kind === "skip") return;
		if (candidate.kind === "header") {
			applyHeader(tx.state, candidate.header);
			return;
		}
		tx.state.headerPhase = false;
	}
	applyEntryLine(tx, rawLine, tx.state.since);
};

const parsedFromState = (state: ParseState) => {
	const dayEnd = state.maxTime - 1;
	const localized = localizeUsageEvents(state.events, dayEnd);
	const activityDays = new Set(Object.keys(localized.days));
	for (const time of state.activityTimes) {
		const key = validLocalDate(time, dayEnd);
		if (!key) continue;
		activityDays.add(key);
		(localized.days[key] ??= emptyTotals());
	}
	const project = state.cwd ? projectKey(state.cwd) : "";
	const label = state.cwd ? projectLabel(state.cwd) : "";
	return {
		id: state.header?.id ?? "",
		project,
		projectLabel: label,
		...(Number.isFinite(state.startedAt) ? { startedAt: state.startedAt } : {}),
		...(Number.isFinite(state.endedAt) ? { endedAt: state.endedAt } : {}),
		days: localized.days,
		dayHours: localized.dayHours,
		dayModels: localized.dayModels,
		models: localized.models,
		events: state.events,
		activityTimes: state.activityTimes,
		activeDays: activityDays.size,
		tools: plainRecord(state.tools),
		stops: plainRecord(state.stops),
		userMessages: state.userMessages,
		assistantMs: state.assistantMs,
		longestRun: state.longestRun,
		peakContext: state.peakContext,
		compactions: state.compactions,
		assistantOutput: state.assistantOutput,
	};
};

export type ParsedSession = ReturnType<typeof parsedFromState>;

const parsedWithTail = (state: ParseState, rawLine: string): ParsedSession => {
	const tx = createTransaction(state);
	processCompleteLine(tx, rawLine);
	return parsedFromState(tx.state);
};

const recordForkEntry = (entry: unknown, signatures: Set<string>, ids: Set<string>): void => {
	if (!isRecord(entry) || entryKind(entry) === "session") return;
	signatures.add(JSON.stringify(entry));
	if (typeof entry.id === "string" && entry.id) ids.add(entry.id);
};

const forkOriginOf = (signatures: Set<string>, ids: Set<string>): ForkOrigin | undefined =>
	signatures.size > 0 ? { signatures, ids } : undefined;

const resolveParentPath = (parentSession: string | undefined, childPath?: string): string | undefined => {
	if (!parentSession) return undefined;
	const base = childPath ? dirname(resolve(childPath)) : process.cwd();
	const parent = isAbsolute(parentSession) ? resolve(parentSession) : resolve(base, parentSession);
	if (childPath && resolve(childPath) === parent) return undefined;
	return parent;
};

const readForkOriginSync = (parentPath: string): ForkOrigin | undefined => {
	try {
		const signatures = new Set<string>();
		const ids = new Set<string>();
		for (const line of readFileSync(parentPath, "utf8").split("\n")) {
			const trimmed = line.replace(/^\uFEFF/, "").trim();
			if (!trimmed) continue;
			recordForkEntry(parseJson(trimmed), signatures, ids);
		}
		return forkOriginOf(signatures, ids);
	} catch {
		return undefined;
	}
};

const readForkOriginAsync = async (parentPath: string): Promise<ForkOrigin | undefined> => {
	try {
		const handle = await open(parentPath, "r");
		try {
			const signatures = new Set<string>();
			const ids = new Set<string>();
			const chunkBuffer = Buffer.allocUnsafe(64 * 1024);
			let pending: Buffer[] = [];
			let position = 0;
			const consume = (raw: string) => {
				const trimmed = raw.replace(/^\uFEFF/, "").trim();
				if (trimmed) recordForkEntry(parseJson(trimmed), signatures, ids);
			};
			while (true) {
				const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, position);
				if (bytesRead <= 0) break;
				position += bytesRead;
				const chunk = chunkBuffer.subarray(0, bytesRead);
				let start = 0;
				while (start < bytesRead) {
					const newline = chunk.indexOf(0x0a, start);
					if (newline < 0) break;
					const piece = Buffer.from(chunk.subarray(start, newline));
					if (pending.length > 0) {
						pending.push(piece);
						consume(Buffer.concat(pending).toString("utf8"));
						pending = [];
					} else {
						consume(piece.toString("utf8"));
					}
					start = newline + 1;
				}
				if (start < bytesRead) pending.push(Buffer.from(chunk.subarray(start)));
			}
			if (pending.length > 0) consume(Buffer.concat(pending).toString("utf8"));
			return forkOriginOf(signatures, ids);
		} finally {
			await handle.close().catch(() => {});
		}
	} catch {
		return undefined;
	}
};

const findHeaderInBuffer = (buf: Buffer): SessionHeader | undefined => {
	let start = 0;
	while (start < buf.length) {
		const newline = buf.indexOf(0x0a, start);
		const end = newline < 0 ? buf.length : newline;
		const candidate = headerCandidate(buf.toString("utf8", start, end));
		if (candidate.kind === "header") return candidate.header;
		if (candidate.kind === "other") return undefined;
		if (newline < 0) break;
		start = newline + 1;
	}
	return undefined;
};

const readHeaderFromHandle = async (handle: Awaited<ReturnType<typeof open>>): Promise<SessionHeader | undefined> => {
	const chunkBuffer = Buffer.allocUnsafe(64 * 1024);
	let pending: Buffer[] = [];
	let position = 0;
	const consume = (raw: string): { done: boolean; header?: SessionHeader } => {
		const candidate = headerCandidate(raw);
		if (candidate.kind === "skip") return { done: false };
		if (candidate.kind === "header") return { done: true, header: candidate.header };
		return { done: true };
	};
	while (true) {
		const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, position);
		if (bytesRead <= 0) break;
		position += bytesRead;
		const chunk = chunkBuffer.subarray(0, bytesRead);
		let start = 0;
		while (start < bytesRead) {
			const newline = chunk.indexOf(0x0a, start);
			if (newline < 0) break;
			const piece = Buffer.from(chunk.subarray(start, newline));
			const raw = pending.length > 0 ? Buffer.concat([...pending, piece]).toString("utf8") : piece.toString("utf8");
			pending = [];
			const result = consume(raw);
			if (result.done) return result.header;
			start = newline + 1;
		}
		if (start < bytesRead) pending.push(Buffer.from(chunk.subarray(start)));
	}
	if (pending.length > 0) return consume(Buffer.concat(pending).toString("utf8")).header;
	return undefined;
};

export function parseSessionBuffer(buf: Buffer, now = Date.now()): ParsedSession {
	const maxTime = endOfLocalDay(now);
	const header = findHeaderInBuffer(buf);
	const parentPath = resolveParentPath(header?.parentSession);
	const forkOrigin = parentPath ? readForkOriginSync(parentPath) : undefined;
	const tx = createTransaction(createParseState(maxTime, forkOrigin), maxTime);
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

type HashState = ReturnType<typeof createHash>;

const updateHashRange = async (handle: Awaited<ReturnType<typeof open>>, start: number, length: number, hash: HashState): Promise<boolean> => {
	const buffer = Buffer.allocUnsafe(64 * 1024);
	let read = 0;
	while (read < length) {
		const want = Math.min(buffer.length, length - read);
		const { bytesRead } = await handle.read(buffer, 0, want, start + read);
		if (bytesRead <= 0) return false;
		hash.update(buffer.subarray(0, bytesRead));
		read += bytesRead;
	}
	return true;
};

const cursorMatches = async (
	handle: Awaited<ReturnType<typeof open>>,
	cursor: SessionParseCursor,
	info: { size: number; mtimeMs: number; ctimeMs?: number; dev: number; ino: number },
): Promise<HashState | undefined> => {
	if (cursor.offset <= 0 || !cursor.anchor) return undefined;
	if (cursor.dev !== undefined && cursor.ino !== undefined && (cursor.dev !== info.dev || cursor.ino !== info.ino)) return undefined;
	if (info.size === cursor.size) {
		if (cursor.mtimeMs !== undefined && info.mtimeMs !== cursor.mtimeMs) return undefined;
		if (cursor.ctimeMs !== undefined && info.ctimeMs !== undefined && info.ctimeMs !== cursor.ctimeMs) return undefined;
	}
	if (info.size < cursor.offset) return undefined;
	const hash = createHash("sha256");
	if (!await updateHashRange(handle, 0, cursor.offset, hash)) return undefined;
	return hash.copy().digest("hex") === cursor.anchor.prefixHash ? hash : undefined;
};

export async function parseSessionFile(file: SessionFile, cursor?: SessionParseCursor, now = Date.now()): Promise<{ parsed?: ParsedSession; cursor?: SessionParseCursor }> {
	try {
		const maxTime = endOfLocalDay(now);
		const handle = await open(file.path, "r");
		try {
			const info = await handle.stat();
			const header = await readHeaderFromHandle(handle);
			const parentPath = resolveParentPath(header?.parentSession, file.path);
			const reusableHash = cursor !== undefined
				&& cursor.state.maxTime === maxTime
				&& info.size >= cursor.offset
				? await cursorMatches(handle, cursor, info) : undefined;
			const reusable = reusableHash ? cursor : undefined;
			let startOffset = reusable ? reusable.offset : 0;
			const knownForkOrigin = reusable?.state.forkOrigin;
			const forkOrigin = knownForkOrigin ?? (parentPath ? await readForkOriginAsync(parentPath) : undefined);
			let base = createParseState(maxTime, forkOrigin);
			if (reusable) {
				base = { ...reusable.state, forkOrigin: forkOrigin ?? reusable.state.forkOrigin, maxTime };
			}
			const run = async (from: number, initial: ParseState, hash: HashState) => {
				const tx = createTransaction(initial, maxTime);
				let pending: Buffer[] = [];
				let position = from;
				let lastComplete = from;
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
							pending.push(Buffer.from(piece));
							const line = Buffer.concat(pending);
							hash.update(line);
							hash.update("\n");
							processCompleteLine(tx, line.toString("utf8"));
							pending = [];
						} else {
							hash.update(piece);
							hash.update("\n");
							processCompleteLine(tx, piece.toString("utf8"));
						}
						start = newline + 1;
						lastComplete = chunkStart + start;
					}
					if (start < bytesRead) pending.push(Buffer.from(chunk.subarray(start)));
				}
				const tail = pending.length > 0 ? Buffer.concat(pending).toString("utf8") : "";
				const parsed = tail.length > 0 ? parsedWithTail(tx.state, tail) : parsedFromState(tx.state);
				return { tx, parsed, position, lastComplete, hash };
			};
			let result = await run(startOffset, base, reusableHash ?? createHash("sha256"));
			if (startOffset > 0) {
				const after = await handle.stat();
				if (after.size < startOffset) {
					startOffset = 0;
					result = await run(0, createParseState(maxTime, forkOrigin), createHash("sha256"));
				}
			}
			const anchor = result.lastComplete > 0 ? { prefixHash: result.hash.digest("hex") } : undefined;
			const cursorResult: SessionParseCursor = {
				size: result.position,
				offset: result.lastComplete,
				state: result.tx.state,
				...(anchor ? { anchor } : {}),
				...(Number.isFinite(info.mtimeMs) ? { mtimeMs: info.mtimeMs } : {}),
				...(Number.isFinite(info.ctimeMs) ? { ctimeMs: info.ctimeMs } : {}),
				...(Number.isFinite(info.dev) ? { dev: info.dev } : {}),
				...(Number.isFinite(info.ino) ? { ino: info.ino } : {}),
			};
			return { parsed: result.parsed, cursor: cursorResult };
		} finally {
			await handle.close().catch(() => {});
		}
	} catch {
		return {};
	}
}

const summaryOf = (file: SessionFile, parsed: ParsedSession, startedAt: number, totals: UsageTotals): SessionSummary => ({
	id: parsed.id || file.path,
	key: file.path,
	project: parsed.project || "unknown",
	label: parsed.projectLabel || parsed.project || "unknown",
	startedAt,
	endedAt: parsed.endedAt ?? startedAt,
	totals,
	activeDays: parsed.activeDays,
	...pick(parsed, ["models", "tools", "userMessages", "assistantMs", "longestRun", "peakContext", "compactions", "assistantOutput", "stops"]),
});

export const toFileRecord = (file: SessionFile, parsed: ParsedSession, _cutoff30d?: string, localDay = dateKey(new Date())): FileRecord => {
	const totals = emptyTotals();
	for (const event of parsed.events) addTotals(totals, event.totals);
	if (!hasSessionActivity(totals, parsed.tools, parsed.assistantOutput)) {
		return { ...revisionFields(file), localDay, empty: 1 };
	}
	const startedAt = parsed.startedAt ?? file.mtimeMs;
	const session = summaryOf(file, parsed, startedAt, totals);
	return {
		...revisionFields(file),
		localDay,
		...(parsed.project ? { project: parsed.project, projectLabel: parsed.projectLabel } : {}),
		events: parsed.events,
		activityTimes: parsed.activityTimes,
		session,
	};
};

export type UsageParseItem = {
	file: SessionFile;
	cursor?: SessionParseCursor;
};

export type UsageParseResult = {
	record?: FileRecord;
	cursor?: SessionParseCursor;
};

export const parseUsageItem = async (item: UsageParseItem, now: number, day: string): Promise<UsageParseResult> => {
	const { parsed, cursor } = await parseSessionFile(item.file, item.cursor, now);
	if (!parsed) return {};
	const record = toFileRecord(item.file, parsed, undefined, day);
	return cursor ? { record, cursor } : { record };
};
