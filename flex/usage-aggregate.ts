import { addCount, addTotals, emptyCount, emptyTotals, type UsageCount, type UsageTotals } from "../session.ts";
import { dateKey, recentDateKeys } from "../format.ts";
import { addModelMap, type FileRecord, type HourBucket, type ModelUsage } from "./usage-parser.ts";
import { buildSessionReview, type SessionReview, type SessionSummary } from "./session-stats.ts";

export type ProjectUsage = UsageCount & { sessions: number; label: string };

export type UsageStreaks = {
	current: number;
	longest: number;
	activeDays: number;
	bestDay: { date: string; total: number; cost: number } | null;
	biggestSession: { project: string; total: number; cost: number; date: string } | null;
};

export type UsageRhythm = { hours: number[]; weekdays: number[] };
export type ByPeriod<T> = { today: T; week: T; month: T; allTime: T };
export type HourSummary = UsageCount & { hour: number };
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

const PERIODS = ["today", "week", "month", "allTime"] as const;
type UsageWindow = {
	keys: ReadonlySet<string> | null;
	models: Record<string, ModelUsage>;
	projects: Record<string, ProjectUsage>;
};

const ymd = (iso: string): [number, number, number] =>
	iso.split("-").map(Number) as [number, number, number];

const dayNumber = (iso: string): number => {
	const [y, m, d] = ymd(iso);
	return Math.floor(Date.UTC(y || 1970, (m || 1) - 1, d || 1) / 86_400_000);
};

const weekdayOf = (iso: string): number => {
	const day = dayNumber(iso);
	return (((day + 4) % 7) + 7) % 7;
};

function computeStreaks(byDay: Record<string, UsageTotals>, todayKey: string): UsageStreaks {
	let activeDays = 0;
	let bestDay: UsageStreaks["bestDay"] = null;
	const daySet = new Set<number>();
	for (const [date, bucket] of Object.entries(byDay)) {
		if (bucket.total <= 0) continue;
		activeDays++;
		daySet.add(dayNumber(date));
		if (!bestDay || bucket.total > bestDay.total || (bucket.total === bestDay.total && date.localeCompare(bestDay.date) < 0)) {
			bestDay = { date, total: bucket.total, cost: bucket.cost };
		}
	}
	let longest = 0;
	for (const day of daySet) {
		if (daySet.has(day - 1)) continue;
		let run = 1;
		while (daySet.has(day + run)) run++;
		if (run > longest) longest = run;
	}
	let current = 0;
	if (daySet.size > 0) {
		let last = Number.NEGATIVE_INFINITY;
		for (const day of daySet) if (day > last) last = day;
		let run = 1;
		while (daySet.has(last - run)) run++;
		if (dayNumber(todayKey) - last <= 1) current = run;
	}
	return { current, longest, activeDays, bestDay, biggestSession: null };
}

export const aggregateLight = (records: Iterable<FileRecord>, sessions: number, updatedAt: number): UsageSummary => {
	const now = new Date();
	const monthKeys = recentDateKeys(30, now);
	const monthSet = new Set(monthKeys);
	const weekSet = new Set(monthKeys.slice(-7));
	const todayKey = dateKey(now);
	const byDay: Record<string, UsageTotals> = {};
	const allTime = emptyTotals();
	const month = emptyTotals();
	const week = emptyTotals();
	const today = emptyTotals();
	for (const record of records) {
		if (record.empty) continue;
		for (const [key, bucket] of Object.entries(record.days)) {
			addTotals((byDay[key] ??= emptyTotals()), bucket);
			addTotals(allTime, bucket);
			if (monthSet.has(key)) addTotals(month, bucket);
			if (weekSet.has(key)) addTotals(week, bucket);
			if (key === todayKey) addTotals(today, bucket);
		}
	}
	return {
		allTime,
		month,
		week,
		today,
		models: {},
		streaks: computeStreaks(byDay, todayKey),
		recentDays: [],
		sessions,
		updatedAt,
	};
};

function* sessionSummaries(records: readonly FileRecord[]): Generator<SessionSummary> {
	for (const record of records) if (!record.empty) yield record.session;
}

export function aggregate(records: Iterable<FileRecord>, sessions: number, updatedAt: number): DetailedUsageStats {
	const recordList = [...records];
	const byDay: Record<string, UsageTotals> = {};
	const byDayHour: Record<string, Record<number, HourBucket>> = {};
	const rhythm: UsageRhythm = { hours: new Array<number>(24).fill(0), weekdays: new Array<number>(7).fill(0) };
	const summary = { allTime: emptyTotals(), month: emptyTotals(), week: emptyTotals(), today: emptyTotals() };
	let biggestSession: UsageStreaks["biggestSession"] = null;
	const now = new Date();
	const yearKeys = recentDateKeys(365, now);
	const monthKeys = yearKeys.slice(-30);
	const weekKeys = monthKeys.slice(-7);
	const todayKey = dateKey(now);
	const monthSet = new Set(monthKeys);
	const weekSet = new Set(weekKeys);
	const windows: ByPeriod<UsageWindow> = {
		allTime: { keys: null, models: {}, projects: {} },
		today: { keys: new Set([todayKey]), models: {}, projects: {} },
		week: { keys: weekSet, models: {}, projects: {} },
		month: { keys: monthSet, models: {}, projects: {} },
	};

	for (const record of recordList) {
		if (record.empty) continue;
		const projectKey = record.project || "unknown";
		const label = record.projectLabel || projectKey;
		const recordKeys = Object.keys(record.days);
		const recordTotals = { allTime: emptyTotals(), month: emptyTotals(), week: emptyTotals(), today: emptyTotals() };
		for (const key of recordKeys) {
			const bucket = record.days[key];
			if (!bucket) continue;
			addTotals((byDay[key] ??= emptyTotals()), bucket);
			addTotals(summary.allTime, bucket);
			addTotals(recordTotals.allTime, bucket);
			if (monthSet.has(key)) {
				addTotals(recordTotals.month, bucket);
				addTotals(summary.month, bucket);
			}
			if (weekSet.has(key)) {
				addTotals(recordTotals.week, bucket);
				addTotals(summary.week, bucket);
			}
			if (key === todayKey) {
				addTotals(recordTotals.today, bucket);
				addTotals(summary.today, bucket);
			}
		}
		for (const period of PERIODS) {
			const win = windows[period];
			const totals = recordTotals[period];
			if (totals.total <= 0) continue;
			const project = (win.projects[projectKey] ??= { ...emptyCount(), sessions: 0, label });
			Object.assign(project, { label, sessions: project.sessions + 1 });
			addCount(project, totals);
			if (period === "allTime" && (!biggestSession || totals.total > biggestSession.total)) {
				let latest = "";
				for (const key of recordKeys) if (key > latest) latest = key;
				biggestSession = { project: label, total: totals.total, cost: totals.cost, date: latest };
			}
		}
		if (record.dayModels) {
			for (const [key, models] of Object.entries(record.dayModels)) {
				addModelMap(windows.allTime.models, models);
				if (key === todayKey) addModelMap(windows.today.models, models);
				if (weekSet.has(key)) addModelMap(windows.week.models, models);
				if (monthSet.has(key)) addModelMap(windows.month.models, models);
			}
		}
		addModelMap(windows.allTime.models, record.models);
		for (const [key, map] of Object.entries(record.dayHours ?? {})) {
			const targetDay = (byDayHour[key] ??= {});
			for (const [hKey, bucket] of Object.entries(map)) {
				const h = Number(hKey);
				if (h >= 0 && h <= 23) {
					rhythm.hours[h] = (rhythm.hours[h] ?? 0) + bucket.total;
					addCount((targetDay[h] ??= emptyCount()), bucket);
				}
			}
		}
		if (Array.isArray(record.hours)) {
			for (let h = 0; h < 24; h++) {
				rhythm.hours[h] = (rhythm.hours[h] ?? 0) + (record.hours[h] || 0);
			}
		}
	}

	const weekdayByKey = new Map<string, number>();
	let firstKey: string | undefined;
	for (const [key, bucket] of Object.entries(byDay)) {
		if (firstKey === undefined || key < firstKey) firstKey = key;
		const weekday = weekdayOf(key);
		weekdayByKey.set(key, weekday);
		rhythm.weekdays[weekday] = (rhythm.weekdays[weekday] ?? 0) + bucket.total;
	}

	const rhythmFor = (period: ReadonlySet<string> | null): UsageRhythm => {
		if (!period) return rhythm;
		const hours = new Array<number>(24).fill(0);
		const weekdays = new Array<number>(7).fill(0);
		for (const key of period) {
			const hourMap = byDayHour[key];
			if (hourMap) {
				for (const [hKey, bucket] of Object.entries(hourMap)) {
					const h = Number(hKey);
					if (Number.isInteger(h) && h >= 0 && h <= 23) hours[h] = (hours[h] ?? 0) + bucket.total;
				}
			}
			const bucket = byDay[key];
			if (bucket) {
				const weekday = weekdayByKey.get(key);
				if (weekday !== undefined) weekdays[weekday] = (weekdays[weekday] ?? 0) + bucket.total;
			}
		}
		return { hours, weekdays };
	};

	const byPeriod = <T>(select: (window: UsageWindow) => T): ByPeriod<T> =>
		Object.fromEntries(PERIODS.map((period) => [period, select(windows[period])])) as ByPeriod<T>;
	const span = firstKey === undefined
		? 0
		: Math.min(1826, Math.max(1, dayNumber(todayKey) - dayNumber(firstKey < todayKey ? firstKey : todayKey) + 1));
	const allDaysKeys = span === 0 ? monthKeys : span <= yearKeys.length ? yearKeys.slice(-span) : recentDateKeys(span, now);
	const daySummary = (date: string): DaySummary => ({
		date,
		total: byDay[date]?.total ?? 0,
		cost: byDay[date]?.cost ?? 0,
		messages: byDay[date]?.messages ?? 0,
	});
	const streaks = computeStreaks(byDay, todayKey);

	return {
		allTime: summary.allTime,
		month: summary.month,
		week: summary.week,
		today: summary.today,
		models: windows.allTime.models,
		modelsByPeriod: byPeriod((win) => win.models),
		projects: windows.allTime.projects,
		projectsByPeriod: byPeriod((win) => win.projects),
		streaks: { ...streaks, biggestSession },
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
		sessionReview: buildSessionReview(sessionSummaries(recordList), now),
		sessions,
		updatedAt,
	};
}
