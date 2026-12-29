import { isRecord } from "../util.ts";
import type { UsageCount, UsageTotals } from "../session.ts";
import type { SessionRevision } from "./sessions.ts";

const COUNT_KEYS = ["total", "cost", "messages"] as const;
const TOTAL_KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total", "cost", "messages"] as const;

export const emptyRecord = <T,>(): Record<string, T> => Object.create(null) as Record<string, T>;
export const plainRecord = <T,>(record: Record<string, T>): Record<string, T> =>
	Object.fromEntries(Object.entries(record));
export const plainNestedRecord = <T,>(record: Record<string, Record<string, T>>): Record<string, Record<string, T>> =>
	Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, plainRecord(nested)]));
export const pick = <T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> =>
	Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;
export const isUsageCountRecord = (value: unknown): value is UsageCount => {
	if (!isRecord(value)) return false;
	for (const key of COUNT_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
export const isUsageTotalsRecord = (value: unknown): value is UsageTotals => {
	if (!isRecord(value)) return false;
	for (const key of TOTAL_KEYS) if (typeof value[key] !== "number") return false;
	return true;
};
export const isModelMap = (value: unknown): value is Record<string, UsageCount> => {
	if (!isRecord(value)) return false;
	for (const key in value) if (Object.hasOwn(value, key) && !isUsageCountRecord(value[key])) return false;
	return true;
};
export const revisionFields = (file: SessionRevision): SessionRevision => ({
	size: file.size,
	mtimeMs: file.mtimeMs,
	...(file.ctimeMs !== undefined ? { ctimeMs: file.ctimeMs } : {}),
	...(file.dev !== undefined ? { dev: file.dev } : {}),
	...(file.ino !== undefined ? { ino: file.ino } : {}),
});
