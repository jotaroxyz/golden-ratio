import { addCount, addTotals, emptyCount, emptyTotals, type UsageCount, type UsageTotals } from "../session.ts";
import { dateKey, recentDateKeys } from "../format.ts";
import { addModelMap, type FileRecord, type HourBucket, type ModelUsage } from "./usage-parser.ts";
import { buildSessionReview, type SessionReview } from "./session-stats.ts";

export type ProjectUsage = UsageCount & { sessions: number; label: string };

export type UsageStreaks = {
	current: number;
	longest: number;
	activeDays: number;
	bestDay: { date: string; total: number; cost: number } | null;
	biggestSession: { project: string; total: number; cost: number; date: string } | null;
};

export type UsageRhythm = { hours: number[]; weekdays: number[] };
export type HourSummary = UsageCount & { hour: number };
export type ByPeriod<T> = { today: T; week: T; month: T; allTime: T };
export type RhythmByPeriod = ByPeriod<UsageRhythm>;
export type DailyUsage = UsageTotals & { date: string };
export type DaySummary = UsageCount & { date: string };

export type UsageStats = {
	allTime: UsageTotals;
	month: UsageTotals;
	week: UsageTotals;
	today: UsageTotals;
	models: Record<string, ModelUsage>;
	modelsByPeriod?: ByPeriod<Record<string, ModelUsage>>;
	projects?: Record<string, ProjectUsage>;
	projectsByPeriod?: ByPeriod<Record<string, ProjectUsage>>;
	streaks?: UsageStreaks;
	rhythm?: UsageRhythm;
	rhythmByPeriod?: RhythmByPeriod;
	todayHours?: HourSummary[];
	recentDays: DailyUsage[];
	yearDays?: DaySummary[];
	allDays?: DaySummary[];
	sessions: number;
	sessionsByPeriod?: ByPeriod<number>;
	sessionReview?: SessionReview;
	updatedAt: number;
};

export type UsageSummary = Pick<UsageStats, "allTime" | "month" | "week" | "today" | "models" | "recentDays" | "sessions" | "updatedAt"> & {
	streaks: UsageStreaks;
};
export type DetailedUsageStats = Required<UsageStats>;

type UsageWindow = {
	keys: ReadonlySet<string> | null;
	models: Record<string, ModelUsage>;
	projects: Record<string, ProjectUsage>;
};

const ymd = (iso: string): [number, number, number] => {
	const [y, m, d] = iso.split("-").map(Number);
	return [y || 1970, (m || 1) - 1, d || 1];
};

const dayNumber = (iso: string): number => {
	const [y, m, d] = ymd(iso);
	return Math.floor(Date.UTC(y, m, d) / 86_400_000);
};

const weekdayOf = (iso: string): number => {
	const [y, m, d] = ymd(iso);
	return new Date(y, m, d).getDay();
};

function computeStreaks(byDay: Record<string, UsageTotals>, todayKey: string): UsageStreaks {
	const activeDays = Object.entries(byDay).filter(([, bucket]) => bucket.total > 0).sort(([a], [b]) => a.localeCompare(b));
	let longest = 0;
	let current = 0;
	let prev = Number.NaN;
	let bestDay: UsageStreaks["bestDay"] = null;
	for (const [key, bucket] of activeDays) {
		const n = dayNumber(key);
		current = n - prev === 1 ? current + 1 : 1;
		prev = n;
		longest = Math.max(longest, current);
		if (!bestDay || bucket.total > bestDay.total) {
			bestDay = { date: key, total: bucket.total, cost: bucket.cost };
		}
	}
	if (dayNumber(todayKey) - prev > 1) current = 0;
	return { current, longest, activeDays: activeDays.length, bestDay, biggestSession: null };
}

const sumPeriod = (byDay: Record<string, UsageTotals>, period: Iterable<string>): UsageTotals => {
	const totals = emptyTotals();
	for (const key of period) if (byDay[key]) addTotals(totals, byDay[key]);
	return totals;
};

const collectDays = (records: Iterable<FileRecord>): Record<string, UsageTotals> => {
	const byDay: Record<string, UsageTotals> = {};
	for (const record of records) {
		if (record.empty) continue;
		for (const [key, bucket] of Object.entries(record.days)) addTotals((byDay[key] ??= emptyTotals()), bucket);
	}
	return byDay;
};

const summarizeDays = (byDay: Record<string, UsageTotals>, sessions: number, updatedAt: number, now = new Date()): UsageSummary => {
	const monthKeys = recentDateKeys(30, now);
	return {
		allTime: sumPeriod(byDay, Object.keys(byDay).sort()),
		month: sumPeriod(byDay, monthKeys),
		week: sumPeriod(byDay, monthKeys.slice(-7)),
		today: sumPeriod(byDay, monthKeys.slice(-1)),
		models: {},
		streaks: computeStreaks(byDay, dateKey(now)),
		recentDays: [],
		sessions,
		updatedAt,
	};
};

export const aggregateLight = (records: Iterable<FileRecord>, sessions: number, updatedAt: number): UsageSummary =>
	summarizeDays(collectDays(records), sessions, updatedAt);

export function aggregate(records: Iterable<FileRecord>, sessions: number, updatedAt: number): DetailedUsageStats {
	const recordList = [...records];
	const byDay = collectDays(recordList);
	const byDayHour: Record<string, Record<number, HourBucket>> = {};
	const hours = new Array<number>(24).fill(0);
	const weekdays = new Array<number>(7).fill(0);
	let biggestSession: UsageStreaks["biggestSession"] = null;
	const now = new Date();
	const yearKeys = recentDateKeys(365, now);
	const monthKeys = yearKeys.slice(-30);
	const todayKey = dateKey(now);
	const window = (keys: ReadonlySet<string> | null): UsageWindow => ({ keys, models: {}, projects: {} });
	const windows: ByPeriod<UsageWindow> = {
		allTime: window(null),
		today: window(new Set([todayKey])),
		week: window(new Set(monthKeys.slice(-7))),
		month: window(new Set(monthKeys)),
	};
	const windowList = Object.values(windows);

	for (const record of recordList) {
		if (record.empty) continue;
		const recordKeys = Object.keys(record.days);
		const proj = record.project || "unknown";
		const label = record.projectLabel || proj;
		for (const win of windowList) {
			const keys = win.keys;
			const totals = sumPeriod(record.days, keys ? recordKeys.filter((key) => keys.has(key)) : recordKeys);
			if (totals.total > 0) {
				const project = (win.projects[proj] ??= { ...emptyCount(), sessions: 0, label });
				project.label = label;
				project.sessions++;
				addCount(project, totals);
				if (!keys && (!biggestSession || totals.total > biggestSession.total)) {
					biggestSession = { project: label, total: totals.total, cost: totals.cost, date: recordKeys.toSorted().at(-1) ?? "" };
				}
			}
			for (const [key, models] of Object.entries(record.dayModels ?? {})) {
				if (!keys || keys.has(key)) addModelMap(win.models, models);
			}
		}
		addModelMap(windows.allTime.models, record.models);
		for (const [key, map] of Object.entries(record.dayHours ?? {})) {
			const targetDay = (byDayHour[key] ??= {});
			for (const [hKey, bucket] of Object.entries(map)) {
				const h = Number(hKey);
				if (h < 0 || h > 23) continue;
				hours[h] = (hours[h] ?? 0) + bucket.total;
				addCount((targetDay[h] ??= emptyCount()), bucket);
			}
		}
		if (Array.isArray(record.hours)) {
			for (let h = 0; h < 24; h++) hours[h] = (hours[h] ?? 0) + (record.hours[h] || 0);
		}
	}

	const sortedDays = Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b));
	for (const [key, bucket] of sortedDays) {
		const weekday = weekdayOf(key);
		weekdays[weekday] = (weekdays[weekday] ?? 0) + bucket.total;
	}
	const rhythm: UsageRhythm = { hours, weekdays };
	const rhythmFor = (period: ReadonlySet<string> | null): UsageRhythm => {
		if (!period) return rhythm;
		const hours = new Array<number>(24).fill(0);
		const weekdays = new Array<number>(7).fill(0);
		for (const key of period) {
			const weekday = weekdayOf(key);
			weekdays[weekday] = (weekdays[weekday] ?? 0) + (byDay[key]?.total ?? 0);
			for (let h = 0; h < 24; h++) hours[h] = (hours[h] ?? 0) + (byDayHour[key]?.[h]?.total ?? 0);
		}
		return { hours, weekdays };
	};
	const byPeriod = <T>(select: (window: UsageWindow) => T): ByPeriod<T> => ({
		today: select(windows.today),
		week: select(windows.week),
		month: select(windows.month),
		allTime: select(windows.allTime),
	});
	const allDaysKeys = (() => {
		const firstKey = sortedDays[0]?.[0];
		if (firstKey === undefined) return monthKeys;
		const startIso = firstKey < todayKey ? firstKey : todayKey;
		const span = Math.min(1826, Math.max(1, dayNumber(todayKey) - dayNumber(startIso) + 1));
		return span <= yearKeys.length ? yearKeys.slice(-span) : recentDateKeys(span, now);
	})();
	const daySummary = (date: string): DaySummary => ({
		date, total: byDay[date]?.total ?? 0, cost: byDay[date]?.cost ?? 0, messages: byDay[date]?.messages ?? 0,
	});
	const stats = summarizeDays(byDay, sessions, updatedAt, now);
	return {
		...stats,
		models: windows.allTime.models,
		modelsByPeriod: byPeriod((win) => win.models),
		projects: windows.allTime.projects,
		projectsByPeriod: byPeriod((win) => win.projects),
		streaks: { ...stats.streaks, biggestSession },
		rhythm,
		rhythmByPeriod: byPeriod((win) => rhythmFor(win.keys)),
		todayHours: Array.from({ length: 24 }, (_, hour) => ({ hour, ...(byDayHour[todayKey]?.[hour] ?? emptyCount()) })),
		recentDays: monthKeys.map((date) => ({ date, ...(byDay[date] ?? emptyTotals()) })),
		yearDays: yearKeys.map(daySummary),
		allDays: allDaysKeys.map(daySummary),
		sessionsByPeriod: {
			...byPeriod((win) => Object.values(win.projects).reduce((sum, project) => sum + project.sessions, 0)),
			allTime: sessions,
		},
		sessionReview: buildSessionReview(recordList.flatMap((record) => (record.empty ? [] : [record.session])), now),
	};
}
