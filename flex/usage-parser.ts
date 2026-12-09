import { readFile } from "node:fs/promises";
import { mapConcurrent, projectKey, projectLabel, READ_CONCURRENCY, sessionBufferHeader, type SessionFile, type SessionRevision } from "./sessions.ts";
import { addCount, addUsage, emptyCount, emptyTotals, entryUsage, isDelegatedUsage, isUsageCount, isUsageTotals, usageCost, usageTotal, type UsageCount, type UsageTotals } from "./totals.ts";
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

	let pos = entriesStart;
	while (pos < buf.length) {
		const hit = buf.indexOf(USAGE_NEEDLE, pos);
		if (hit < 0) break;
		let lineEnd = buf.indexOf(0x0a, hit);
		if (lineEnd < 0) lineEnd = buf.length;
		const lineStart = buf.lastIndexOf(0x0a, hit) + 1;
		pos = lineEnd + 1;

		const entry = parseJson(buf.subarray(lineStart, lineEnd).toString("utf8"));
		if (!isRecord(entry) || entry.type === "session" || isDelegatedUsage(entry)) continue;
		const found = entryUsage(entry);
		if (!found) continue;

		const time = Date.parse(String(entry.timestamp));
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
