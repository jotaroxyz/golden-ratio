// @ts-check
// Shared by the Node formatter (format.ts) and the assembled flex dashboard.

/** @typedef {{ trimFallback?: boolean; collapseWhitespace?: boolean; maxLength?: number; truthyValue?: boolean }} InterpolateOptions */
/** @param {unknown} value */
export const num = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : 0;
};

const fullTokensFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
/** @param {number} value */
export const fullTokens = (value) => fullTokensFormat.format(value);
/** @param {unknown} value */
export const full = (value) => fullTokens(Math.round(num(value)));
/** @param {unknown} value */
export const grouped = (value) => full(value).replace(/,/g, "\u2009");

/** @type {readonly (readonly [number, string, number])[]} */
const COMPACT_SCALES = [[1e12, "T", 2], [1e9, "B", 2], [1e6, "M", 2], [1e3, "k", 1]];

/** @param {number} value */
export const compactTokens = (value) => {
	const magnitude = Math.abs(value);
	const first = COMPACT_SCALES.findIndex(([scale]) => magnitude >= scale);
	for (let index = first; index >= 0; index--) {
		const candidate = COMPACT_SCALES[index];
		if (!candidate) continue;
		const [scale, suffix, digits] = candidate;
		const rounded = Number((value / scale).toFixed(digits));
		if (Math.abs(rounded) < 1000) return `${rounded}${suffix}`;
	}
	return fullTokens(value);
};
/** @param {unknown} value */
export const compact = (value) => compactTokens(num(value));

const costLargeFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const costTinyFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 6 });
const costNormalFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number} value */
export const formatCost = (value) => {
	if (!value) return "$0";
	const magnitude = Math.abs(value);
	const format = magnitude >= 1000 ? costLargeFormat : magnitude < 0.01 ? costTinyFormat : costNormalFormat;
	return `$${format.format(value)}`;
};
/** @param {unknown} value */
export const cost = (value) => formatCost(num(value));
const centsFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
/** @param {unknown} value */
export const cents = (value) => `${centsFormat.format(num(value) * 100)}¢`;

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
/** @param {Date} date */
export const clockTime = (date) => clockFormat.format(date);
/** @param {number} timestamp */
export const clock = (timestamp) => clockTime(new Date(timestamp));

/** @param {number} pct */
export const percent = (pct) => `${pct >= 10 || pct === 0 ? Math.round(pct) : pct.toFixed(1)}%`;

/** @param {number} milliseconds */
export const formatDuration = (milliseconds) => {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
	const minutes = Math.floor(seconds % 3600 / 60);
	return `${Math.floor(seconds / 3600)}h${minutes ? ` ${minutes}m` : ""}`;
};
/** @param {number} startedAt */
export const duration = (startedAt) => formatDuration(Date.now() - num(startedAt));

/** @param {Date} date */
export const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
/** @param {Date} [date] */
export const localDateKey = (date = new Date()) => dateKey(date);

/** @param {string} value */
export const parseLocalIso = (value) => {
	const [year = NaN, month = NaN, day = NaN] = value.split("-").map(Number);
	return new Date(year, month - 1, day);
};

/** @template {{ date: string }} T @param {T[]} days @returns {{ slots: (T | null)[], weeks: number }} */
export const buildHeatmapSlots = (days) => {
	const first = days[0];
	if (!first) return { slots: [], weeks: 0 };
	const offset = parseLocalIso(first.date).getDay();
	const weeks = Math.ceil((offset + days.length) / 7);
	/** @type {(T | null)[]} */
	const slots = new Array(weeks * 7).fill(null);
	for (const [index, day] of days.entries()) slots[offset + index] = day;
	return { slots, weeks };
};

/** @param {unknown} value @param {unknown} max */
export const heatmapLevel = (value, max) => {
	const n = num(value);
	return n > 0 ? Math.min(4, Math.max(1, Math.ceil((n / Math.max(1, num(max))) * 4))) : 0;
};

/** @param {unknown} template @param {Record<string, string | number | null | undefined> | null} [vars] @param {InterpolateOptions} [options] */
export const interpolateTemplate = (template, vars = {}, options = {}) => {
	const { trimFallback = false, collapseWhitespace = false, maxLength = Infinity, truthyValue = false } = options;
	const source = vars ?? {};
	let result = String(template ?? "").replace(
		/\{\{\s*([^{}|]+?)(?:\|([^{}]*))?\s*\}\}/g,
		(/** @type {string} */ match, /** @type {string} */ rawName, /** @type {string | undefined} */ fallback) => {
			const lookup = rawName.trim().toLowerCase();
			const value = Object.hasOwn(source, lookup) ? source[lookup] : undefined;
			if (value != null && value !== "" && (!truthyValue || value)) return String(value);
			if (fallback !== undefined) return trimFallback ? fallback.trim() : fallback;
			return "";
		},
	);
	if (collapseWhitespace) result = result.replace(/\s+/g, " ").trim();
	if (maxLength !== Infinity) result = result.slice(0, maxLength);
	return result;
};

/** @param {unknown} template @param {Record<string, string | number | null | undefined> | null} [vars] @param {number} [maxLen] */
export const substituteTemplate = (template, vars = {}, maxLen = 128) => interpolateTemplate(template, vars, { collapseWhitespace: true, maxLength: maxLen });
