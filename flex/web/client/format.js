// @ts-check
// Shared by the Node formatter (format.ts) and the assembled flex dashboard.

/** @param {unknown} value */
export const num = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : 0;
};

/** @param {number} value */
export const fullTokens = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 0 });
/** @param {unknown} value */
export const full = (value) => fullTokens(Math.round(num(value)));
/** @param {unknown} value */
export const grouped = (value) => full(value).replace(/,/g, "\u2009");

/** @type {readonly (readonly [number, string])[]} */
const COMPACT_SCALES = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]];

/** @param {number} value */
export const compactTokens = (value) => {
	const magnitude = Math.abs(value);
	for (const [scale, suffix] of COMPACT_SCALES) {
		if (magnitude >= scale) return `${Number((value / scale).toFixed(scale === 1e3 ? 1 : 2))}${suffix}`;
	}
	return fullTokens(value);
};
/** @param {unknown} value */
export const compact = (value) => compactTokens(num(value));

/** @param {number} value */
export const formatCost = (value) => {
	if (!value) return "$0";
	const magnitude = Math.abs(value);
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: magnitude >= 1000 || magnitude < 0.01 ? 0 : 2,
		maximumFractionDigits: magnitude >= 1000 ? 0 : magnitude < 0.01 ? 6 : 2,
	})}`;
};
/** @param {unknown} value */
export const cost = (value) => formatCost(num(value));
/** @param {unknown} value */
export const cents = (value) => `${(num(value) * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}¢`;

/** @param {Date} date */
export const clockTime = (date) => date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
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
export const dateKey = (date) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
/** @param {Date} [date] */
export const localDateKey = (date = new Date()) => dateKey(date);

/** @param {string} value */
export const parseLocalIso = (value) => {
	const [year = NaN, month = NaN, day = NaN] = value.split("-").map(Number);
	return new Date(year, month - 1, day);
};

/**
 * @template {{ date: string }} T
 * @param {T[]} days
 * @returns {{ slots: (T | null)[], weeks: number }}
 */
export const buildHeatmapSlots = (days) => {
	const first = days[0];
	if (!first) return { slots: [], weeks: 0 };
	const offset = parseLocalIso(first.date).getDay();
	const weeks = Math.ceil((offset + days.length) / 7);
	/** @type {(T | null)[]} */
	const slots = new Array(weeks * 7).fill(null);
	days.forEach((day, index) => { slots[offset + index] = day; });
	return { slots, weeks };
};

/** @param {unknown} value @param {unknown} max */
export const heatmapLevel = (value, max) => {
	const n = num(value);
	return n > 0 ? Math.min(4, Math.max(1, Math.ceil((n / Math.max(1, num(max))) * 4))) : 0;
};

/**
 * @typedef {object} InterpolateOptions
 * @property {boolean} [allowFallback]
 * @property {boolean} [keepUnknown]
 * @property {boolean} [lowercaseKeys]
 * @property {boolean} [trimFallback]
 * @property {boolean} [collapseWhitespace]
 * @property {number} [maxLength]
 * @property {RegExp} [keyPattern]
 * @property {(key: string) => void} [onUnknown]
 * @property {boolean} [truthyValue]
 */

/**
 * @param {unknown} template
 * @param {Record<string, string | number | null | undefined> | null} [vars]
 * @param {InterpolateOptions} [options]
 */
export const interpolateTemplate = (template, vars = {}, options = {}) => {
	const {
		allowFallback = true,
		keepUnknown = false,
		lowercaseKeys = true,
		trimFallback = false,
		collapseWhitespace = false,
		maxLength = Infinity,
		keyPattern,
		onUnknown,
		truthyValue = false,
	} = options;
	const source = vars ?? {};
	let result = String(template ?? "").replace(
		/\{\{\s*([^{}|]+?)(?:\|([^{}]*))?\s*\}\}/g,
		(/** @type {string} */ match, /** @type {string} */ rawName, /** @type {string | undefined} */ fallback) => {
			const key = rawName.trim();
			if (!allowFallback && fallback !== undefined) return match;
			if (keyPattern && !keyPattern.test(key)) return match;
			const lookup = lowercaseKeys ? key.toLowerCase() : key;
			const own = Object.hasOwn(source, lookup);
			const value = own ? source[lookup] : undefined;
			if (value != null && value !== "" && (!truthyValue || value)) return String(value);
			if (!own && keepUnknown) {
				onUnknown?.(lookup);
				return match;
			}
			if (fallback !== undefined) return trimFallback ? fallback.trim() : fallback;
			return "";
		},
	);
	if (collapseWhitespace) result = result.replace(/\s+/g, " ").trim();
	if (maxLength !== Infinity) result = result.slice(0, maxLength);
	return result;
};

/**
 * @param {unknown} template
 * @param {Record<string, string | number | null | undefined> | null} [vars]
 * @param {number} [maxLen]
 */
export const substituteTemplate = (template, vars = {}, maxLen = 128) =>
	interpolateTemplate(template, vars, { collapseWhitespace: true, maxLength: maxLen });
