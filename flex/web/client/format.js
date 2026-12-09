// @ts-check

/** @param {unknown} value */
export const num = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, n) : 0;
};

/** @param {unknown} value */
export const full = (value) => Math.round(num(value)).toLocaleString("en-US");
/** @param {unknown} value */
export const grouped = (value) => full(value).replace(/,/g, "\u2009");

/** @param {unknown} value */
export const compact = (value) => {
	const n = num(value);
	for (const [scale, suffix] of /** @type {readonly (readonly [number, string])[]} */ ([[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]])) {
		if (n >= scale) return `${Number((n / scale).toFixed(scale === 1e3 ? 1 : 2))}${suffix}`;
	}
	return full(n);
};

/** @param {unknown} value */
export const cost = (value) => {
	const n = num(value);
	if (!n) return "$0";
	return `$${n.toLocaleString("en-US", {
		minimumFractionDigits: n >= 1000 || n < 0.01 ? 0 : 2,
		maximumFractionDigits: n >= 1000 ? 0 : n < 0.01 ? 6 : 2,
	})}`;
};

/** @param {unknown} value */
export const cents = (value) => `${(num(value) * 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}¢`;

/** @param {number} timestamp */
export const clock = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** @param {number} startedAt */
export const duration = (startedAt) => {
	const seconds = Math.floor(Math.max(0, Date.now() - num(startedAt)) / 1000);
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
	const minutes = Math.floor(seconds % 3600 / 60);
	return `${Math.floor(seconds / 3600)}h${minutes ? ` ${minutes}m` : ""}`;
};

export const localDateKey = (date = new Date()) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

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

/** @param {unknown} template
 * @param {Record<string, string | number | null | undefined>} [vars] */
export const substituteTemplate = (template, vars = {}, maxLen = 128) =>
	String(template ?? "")
		.replace(/\{\{\s*([^{}|]+?)(?:\|([^{}]*))?\s*\}\}/g, (/** @type {string} */ _, /** @type {string} */ name, /** @type {string | undefined} */ fallback) => {
			const value = vars?.[name.trim().toLowerCase()];
			return value == null || value === "" ? (fallback ?? "") : String(value);
		})
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen);
