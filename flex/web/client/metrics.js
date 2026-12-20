// @ts-check
/** @import { Period } from './client.js' */
/** @import { SessionScopeId } from '../../session-stats.ts' */
/** @typedef {readonly ["cacheRead" | "input" | "output" | "cacheWrite" | "reasoning", string, string]} MixEntry */
import { num } from "./format.js";

/** @typedef {{ key: Period; label: string; description: string; range: { left: string; right: string; empty: string; unit: "hour" | "day" } }} PeriodDefinition */

/** @type {PeriodDefinition} */
const ALL_TIME = {
	key: "allTime",
	label: "all time",
	description: "all time",
	range: { left: "start", right: "today", empty: "no activity recorded", unit: "day" },
};

/** @type {readonly PeriodDefinition[]} */
export const PERIODS = [
	{ key: "today", label: "today", description: "today", range: { left: "00:00", right: "23:00", empty: "no activity today", unit: "hour" } },
	{ key: "week", label: "7 days", description: "last 7 days", range: { left: "7d ago", right: "today", empty: "no activity in last 7 days", unit: "day" } },
	{ key: "month", label: "30 days", description: "last 30 days", range: { left: "30d ago", right: "today", empty: "no activity in last 30 days", unit: "day" } },
	ALL_TIME,
];

/** @param {Period} key @returns {PeriodDefinition} */
export const periodDefinition = (key) => PERIODS.find((entry) => entry.key === key) || ALL_TIME;

/** @param {Period} key */
export const rangeMeta = (key) => {
	const entry = periodDefinition(key);
	return { margin: entry.description, ...entry.range };
};

/** @type {readonly MixEntry[]} */
export const MIX_BUCKETS = [
	["cacheRead", "cache read", "var(--mix-cache)"],
	["input", "input", "var(--mix-input)"],
	["output", "output", "var(--mix-output)"],
	["cacheWrite", "cache write", "var(--mix-write)"],
	["reasoning", "reasoning", "var(--mix-reason)"],
];

/** @param {object | null | undefined} totals */
export const mixBreakdown = (totals) => {
	const source = /** @type {Record<string, unknown>} */ (totals ?? {});
	const values = MIX_BUCKETS.map(([key]) => num(source[key]));
	const sum = values.reduce((acc, value) => acc + value, 0);
	return MIX_BUCKETS.map(([key, label, color], index) => {
		const value = values[index] ?? 0;
		return { key, label, color, value, pct: sum > 0 ? (value / sum) * 100 : 0 };
	});
};

/** @param {object | null | undefined} totals */
export const promptTokenCount = (totals) => {
	const source = /** @type {Record<string, unknown>} */ (totals ?? {});
	return num(source.input) + num(source.cacheRead) + num(source.cacheWrite);
};

/** @param {object | null | undefined} totals */
export const cacheHitRate = (totals) => {
	const prompt = promptTokenCount(totals);
	const source = /** @type {Record<string, unknown>} */ (totals ?? {});
	return prompt > 0 ? (num(source.cacheRead) / prompt) * 100 : 0;
};

/** @param {unknown} value @param {unknown} total */
export const sharePercent = (value, total) => {
	const denominator = num(total);
	return denominator > 0 ? Math.round((num(value) / denominator) * 100) : 0;
};

/** @type {readonly (readonly [SessionScopeId, string])[]} */
export const SESSION_TIME_META = PERIODS.map((entry) => /** @type {readonly [SessionScopeId, string]} */ ([entry.key, entry.label]));

/** @type {readonly (readonly [SessionScopeId, string])[]} */
export const SESSION_COUNT_META = [
	["last7", "last 7 sessions"],
	["last30", "last 30 sessions"],
	["last90", "last 90 sessions"],
];

/** @type {Map<string, string>} */
export const SESSION_SCOPE_META = new Map(/** @type {readonly (readonly [string, string])[]} */ ([...SESSION_TIME_META, ...SESSION_COUNT_META]));
