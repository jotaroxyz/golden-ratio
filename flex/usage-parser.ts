import { readFile } from "node:fs/promises";
import { mapConcurrent, projectKey, projectLabel, READ_CONCURRENCY, sessionBufferHeader, type SessionFile, type SessionRevision } from "./sessions.ts";
import { addCount, addUsage, DELEGATED_ROLE, emptyCount, emptyTotals, entryUsage, isDelegatedUsage, isUsageCount, isUsageTotals, usageCost, usageTotal, type UsageCount, type UsageTotals } from "./totals.ts";
import { dateKey } from "./format.ts";
import { isRecord, isRecordOf } from "./runtime.ts";

export type ModelUsage = UsageCount;
export type HourBucket = UsageCount;

export type FileRecord = SessionRevision & ({ empty: 1 } | {
	empty?: never;
	project?: string;
	projectLabel?: string;
	days: Record<string, UsageTotals>;
	dayHours?: Record<string, Record<number, HourBucket>>;
	dayModels?: Record<string, Record<string, ModelUsage>>;
	models?: Record<string, ModelUsage>;
	hours?: number[];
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
		&& (value.hours === undefined || (Array.isArray(value.hours) && value.hours.every((hour: unknown) => typeof hour === "number")));
}

export type ParsedSession = {
	project: string;
	projectLabel: string;
	days: Record<string, UsageTotals>;
	dayHours: Record<string, Record<number, HourBucket>>;
	dayModels: Record<string, Record<string, ModelUsage>>;
	models: Record<string, ModelUsage>;
};

const USAGE_NEEDLE = Buffer.from('"usage":');
const TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;
const TYPE_RE = /"type"\s*:\s*"([^"]+)"/;
const ROLE_RE = /"role"\s*:\s*"([^"]+)"/;
const PROVIDER_RE = /"provider"\s*:\s*"([^"\\]*)"/;
const MODEL_RE = /"model"\s*:\s*"([^"\\]*)"/;
const FAST_PATH_MIN_LINE = 512;
const FAST_PATH_HEAD = 320;
const FAST_PATH_CONTEXT = 256;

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

const extractMessageUsage = (buf: Buffer, afterKey: number, lineEnd: number): string | null => {
	let i = afterKey;
	while (i < lineEnd && (buf[i] === 0x20 || buf[i] === 0x09)) i++;
	if (i >= lineEnd || buf[i] !== 0x7b) return null;
	let depth = 0;
	let inStr = false;
	let esc = false;
	let objEnd = -1;
	for (let j = i; j < lineEnd; j++) {
		const b = buf[j];
		if (inStr) {
			if (esc) esc = false;
			else if (b === 0x5c) esc = true;
			else if (b === 0x22) inStr = false;
		} else if (b === 0x22) {
			inStr = true;
		} else if (b === 0x7b) {
			depth++;
		} else if (b === 0x7d) {
			depth--;
			if (depth === 0) {
				objEnd = j;
				break;
			}
		}
	}
	if (objEnd < 0) return null;
	let tailBraces = 0;
	let tailBrackets = 0;
	inStr = false;
	esc = false;
	for (let j = objEnd + 1; j < lineEnd; j++) {
		const b = buf[j];
		if (inStr) {
			if (esc) esc = false;
			else if (b === 0x5c) esc = true;
			else if (b === 0x22) inStr = false;
		} else if (b === 0x22) {
			inStr = true;
		} else if (b === 0x7b) {
			tailBraces++;
		} else if (b === 0x7d) {
			tailBraces--;
			if (tailBraces < -2) return null;
		} else if (b === 0x5b) {
			tailBrackets++;
		} else if (b === 0x5d) {
			tailBrackets--;
			if (tailBrackets < 0) return null;
		}
	}
	if (inStr || tailBraces !== -2 || tailBrackets !== 0) return null;
	return buf.subarray(i, objEnd + 1).toString("utf8");
};

export function parseSessionBuffer(buf: Buffer): ParsedSession {
	const { header, entriesStart, forkedAt } = sessionBufferHeader(buf);
	const cwd = header?.cwd ?? "";
	const since = forkedAt ?? Number.NEGATIVE_INFINITY;
	const days: Record<string, UsageTotals> = {};
	const dayHours: Record<string, Record<number, HourBucket>> = {};
	const dayModels: Record<string, Record<string, ModelUsage>> = {};
	const models: Record<string, ModelUsage> = {};

	let pos = entriesStart;
	while (pos < buf.length) {
		const hit = buf.indexOf(USAGE_NEEDLE, pos);
		if (hit < 0) break;
		let lineEnd = buf.indexOf(0x0a, hit);
		if (lineEnd < 0) lineEnd = buf.length;
		const lineStart = buf.lastIndexOf(0x0a, hit) + 1;
		pos = lineEnd + 1;

		let found: { usage: Parameters<typeof addUsage>[1]; model: string } | undefined;
		let timestamp = "";
		if (lineEnd - lineStart > FAST_PATH_MIN_LINE) {
			const headRaw = buf.subarray(lineStart, Math.min(lineEnd, lineStart + FAST_PATH_HEAD)).toString("utf8");
			const contentIdx = headRaw.indexOf('"content":');
			const metaHead = contentIdx >= 0 ? headRaw.slice(0, contentIdx) : headRaw;
			const typeM = TYPE_RE.exec(metaHead);
			const roleM = ROLE_RE.exec(metaHead);
			if (typeM?.[1] === "session" || (contentIdx >= 0 && roleM?.[1] === DELEGATED_ROLE)) continue;
			if (contentIdx >= 0 && typeM?.[1] === "message" && roleM?.[1] === "assistant") {
				const timestampMatch = TS_RE.exec(metaHead)?.[1];
				const rel = buf.subarray(hit, lineEnd).lastIndexOf(USAGE_NEEDLE);
				const lastHit = rel >= 0 ? hit + rel : hit;
				if (timestampMatch && (lastHit === 0 || buf[lastHit - 1] !== 0x5c)) {
					const rawUsage = extractMessageUsage(buf, lastHit + USAGE_NEEDLE.length, lineEnd);
					if (rawUsage) {
						const ctxStr = buf.subarray(Math.max(lineStart, lastHit - FAST_PATH_CONTEXT), lastHit).toString("utf8");
						const closeBracket = ctxStr.lastIndexOf("],");
						if (closeBracket >= 0) {
							const metaTail = ctxStr.slice(closeBracket + 2);
							const provM = PROVIDER_RE.exec(metaTail);
							const modM = MODEL_RE.exec(metaTail);
							if (modM) {
								const u = parseJson(rawUsage);
								if (isRecord(u)) {
									const provider = provM?.[1] || "";
									const model = modM[1] || "";
									found = { usage: u, model: model ? (provider ? `${provider}/${model}` : model) : "unknown" };
									timestamp = timestampMatch;
								}
							}
						}
					}
				}
			}
		}

		if (!found) {
			const entry = parseJson(buf.subarray(lineStart, lineEnd).toString("utf8"));
			if (!isRecord(entry) || entry.type === "session" || isDelegatedUsage(entry)) continue;
			found = entryUsage(entry);
			if (!found) continue;
			timestamp = String(entry.timestamp);
		}

		const time = Date.parse(timestamp);
		if (!Number.isFinite(time) || time < since) continue;
		const date = new Date(time);
		const key = dateKey(date);
		addUsage((days[key] ??= emptyTotals()), found.usage);
		const count: UsageCount = { total: usageTotal(found.usage), cost: usageCost(found.usage), messages: 1 };
		const byHour = (dayHours[key] ??= {});
		addCount((byHour[date.getHours()] ??= emptyCount()), count);
		const byModel = (dayModels[key] ??= {});
		addCount((byModel[found.model] ??= emptyCount()), count);
		addCount((models[found.model] ??= emptyCount()), count);
	}
	return { days, dayHours, dayModels, models, project: projectKey(cwd), projectLabel: projectLabel(cwd) };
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
	};
};
