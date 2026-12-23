import { addCount, addTotals, emptyCount, emptyTotals, type UsageCount, type UsageTotals } from "../session.ts";
import { dateKey, recentDateKeys } from "../format.ts";
import { addModelMap, localizeUsageEvents, validLocalDate, type FileRecord, type HourBucket, type LocalizedUsage, type ModelUsage } from "./usage-parser.ts";
import { buildSessionReview, isMeaningfulSession, type SessionReview, type SessionSummary } from "./session-stats.ts";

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

const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const plainRecord = <T>(record: Record<string, T>): Record<string, T> =>
	Object.fromEntries(Object.entries(record));
const plainNestedRecord = <T>(record: Record<string, Record<string, T>>): Record<string, Record<string, T>> =>
	Object.fromEntries(Object.entries(record).map(([key, nested]) => [key, plainRecord(nested)]));
const plainHourRecord = (record: Record<string, Record<number, HourBucket>>): Record<string, Record<number, HourBucket>> =>
	Object.fromEntries(
		Object.entries(record).map(([key, hours]) => [key, Object.fromEntries(Object.entries(hours))]),
	);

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

const hasUsage = (bucket: UsageTotals | undefined): bucket is UsageTotals =>
	bucket !== undefined && (bucket.total > 0 || bucket.cost > 0);

function computeStreaks(byDay: Record<string, UsageTotals>, todayKey: string, activityDays: ReadonlySet<string> = new Set()): UsageStreaks {
	let activeDays = 0;
	let bestDay: UsageStreaks["bestDay"] = null;
	const daySet = new Set<number>();
	const dates = new Set([...Object.keys(byDay), ...activityDays]);
	for (const date of dates) {
		if (date > todayKey) continue;
		const bucket = byDay[date];
		if (!hasUsage(bucket) && !activityDays.has(date)) continue;
		activeDays++;
		daySet.add(dayNumber(date));
		if (hasUsage(bucket) && (!bestDay || bucket.total > bestDay.total || (bucket.total === bestDay.total && bucket.cost > bestDay.cost)
			|| (bucket.total === bestDay.total && bucket.cost === bestDay.cost && date < bestDay.date))) {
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

const localizeRecord = (record: FileRecord, now: number): LocalizedUsage & { hours?: number[] } => {
	if (record.empty) return { days: {}, dayHours: {}, dayModels: {}, models: {} };
	if (record.events !== undefined) return localizeUsageEvents(record.events, now);
	const todayKey = dateKey(new Date(now));
	const days = emptyRecord<UsageTotals>();
	for (const [key, bucket] of Object.entries(record.days ?? {})) if (key <= todayKey) days[key] = bucket;
	const dayHours = emptyRecord<Record<number, HourBucket>>();
	for (const [key, map] of Object.entries(record.dayHours ?? {})) if (key <= todayKey) dayHours[key] = map;
	const dayModels = emptyRecord<Record<string, ModelUsage>>();
	for (const [key, map] of Object.entries(record.dayModels ?? {})) if (key <= todayKey) dayModels[key] = map;
	const models = emptyRecord<ModelUsage>();
	if (record.models) {
		for (const [model, usage] of Object.entries(record.models)) models[model] = usage;
	} else if (record.dayModels) {
		for (const map of Object.values(dayModels)) addModelMap(models, map);
	}
	return {
		days: plainRecord(days),
		dayHours: plainHourRecord(dayHours),
		dayModels: plainNestedRecord(dayModels),
		models: plainRecord(models),
		...(record.hours ? { hours: record.hours } : {}),
	};
};

const activityTimesFor = (record: FileRecord, now: number): string[] => {
	if (record.empty) return [];
	const keys: string[] = [];
	for (const time of record.activityTimes ?? []) {
		const key = validLocalDate(time, now);
		if (key) keys.push(key);
	}
	return keys;
};

export const aggregateLight = (records: Iterable<FileRecord>, sessions: number, updatedAt: number): UsageSummary => {
	const now = new Date();
	const nowMs = now.getTime();
	const monthKeys = recentDateKeys(30, now);
	const monthSet = new Set(monthKeys);
	const weekSet = new Set(monthKeys.slice(-7));
	const todayKey = dateKey(now);
	const byDay = emptyRecord<UsageTotals>();
	const allTime = emptyTotals();
	const month = emptyTotals();
	const week = emptyTotals();
	const today = emptyTotals();
	const activityDays = new Set<string>();
	for (const record of records) {
		if (record.empty || !isMeaningfulSession(record.session)) continue;
		const localized = localizeRecord(record, nowMs);
		const activeDays = new Set<string>();
		for (const [key, bucket] of Object.entries(localized.days)) {
			if (key > todayKey) continue;
			activeDays.add(key);
			activityDays.add(key);
			addTotals((byDay[key] ??= emptyTotals()), bucket);
			addTotals(allTime, bucket);
			if (monthSet.has(key)) addTotals(month, bucket);
			if (weekSet.has(key)) addTotals(week, bucket);
			if (key === todayKey) addTotals(today, bucket);
		}
		for (const key of activityTimesFor(record, nowMs)) {
			if (key > todayKey) continue;
			activeDays.add(key);
			activityDays.add(key);
			byDay[key] ??= emptyTotals();
		}
		if (activeDays.size === 0) {
			const key = validLocalDate(record.session.endedAt, nowMs) ?? validLocalDate(record.session.startedAt, nowMs);
			if (key) {
				activeDays.add(key);
				activityDays.add(key);
				byDay[key] ??= emptyTotals();
			}
		}
		if (activeDays.size === 0) continue;
	}
	return {
		allTime,
		month,
		week,
		today,
		models: {},
		streaks: computeStreaks(byDay, todayKey, activityDays),
		recentDays: [],
		sessions,
		updatedAt,
	};
};

export function aggregate(records: Iterable<FileRecord>, sessions: number, updatedAt: number): DetailedUsageStats {
	const recordList = [...records];
	const now = new Date();
	const nowMs = now.getTime();
	const byDay = emptyRecord<UsageTotals>();
	const byDayHour = emptyRecord<Record<number, HourBucket>>();
	const rhythm: UsageRhythm = { hours: new Array<number>(24).fill(0), weekdays: new Array<number>(7).fill(0) };
	const summary = { allTime: emptyTotals(), month: emptyTotals(), week: emptyTotals(), today: emptyTotals() };
	let biggestSession: UsageStreaks["biggestSession"] = null;
	const yearKeys = recentDateKeys(365, now);
	const monthKeys = yearKeys.slice(-30);
	const weekKeys = monthKeys.slice(-7);
	const todayKey = dateKey(now);
	const monthSet = new Set(monthKeys);
	const weekSet = new Set(weekKeys);
	const windows: ByPeriod<UsageWindow> = {
		allTime: { keys: null, models: emptyRecord(), projects: emptyRecord() },
		today: { keys: new Set([todayKey]), models: emptyRecord(), projects: emptyRecord() },
		week: { keys: weekSet, models: emptyRecord(), projects: emptyRecord() },
		month: { keys: monthSet, models: emptyRecord(), projects: emptyRecord() },
	};
	const reviewSessions: SessionSummary[] = [];
	const activityDayKeys = new Set<string>();

	for (const record of recordList) {
		if (record.empty || !isMeaningfulSession(record.session)) continue;
		const projectKey = record.project || "unknown";
		const label = record.projectLabel || projectKey;
		const localized = localizeRecord(record, nowMs);
		const activeDays = new Set<string>();
		const recordTotals: ByPeriod<UsageTotals> = {
			allTime: emptyTotals(),
			month: emptyTotals(),
			week: emptyTotals(),
			today: emptyTotals(),
		};
		for (const [key, bucket] of Object.entries(localized.days)) {
			if (key > todayKey) continue;
			activeDays.add(key);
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
		for (const key of activityTimesFor(record, nowMs)) {
			if (key > todayKey) continue;
			activeDays.add(key);
			activityDayKeys.add(key);
			byDay[key] ??= emptyTotals();
		}
		if (activeDays.size === 0) {
			const key = validLocalDate(record.session.endedAt, nowMs) ?? validLocalDate(record.session.startedAt, nowMs);
			if (key) {
				activeDays.add(key);
				byDay[key] ??= emptyTotals();
			}
		}
		if (activeDays.size === 0) continue;
		for (const key of activeDays) activityDayKeys.add(key);
		for (const period of PERIODS) {
			const win = windows[period];
			const inPeriod = period === "allTime" || (win.keys !== null && [...activeDays].some((key) => win.keys?.has(key)));
			if (!inPeriod) continue;
			const project = (win.projects[projectKey] ??= { ...emptyCount(), sessions: 0, label });
			project.label = label;
			project.sessions++;
			addCount(project, recordTotals[period]);
		}
		{
			let latest = "";
			for (const [key, bucket] of Object.entries(localized.days)) {
				if (key <= todayKey && hasUsage(bucket) && key > latest) latest = key;
			}
			if (!latest) for (const key of activeDays) if (key > latest) latest = key;
			if (!latest) {
				const ended = validLocalDate(record.session.endedAt, nowMs);
				if (ended) latest = ended;
			}
			const total = recordTotals.allTime.total;
			const cost = recordTotals.allTime.cost;
			if (!biggestSession || total > biggestSession.total || (total === biggestSession.total && cost > biggestSession.cost)) {
				biggestSession = { project: label, total, cost, date: latest };
			}
		}
		addModelMap(windows.allTime.models, localized.models);
		for (const [key, models] of Object.entries(localized.dayModels)) {
			if (key === todayKey) addModelMap(windows.today.models, models);
			if (weekSet.has(key)) addModelMap(windows.week.models, models);
			if (monthSet.has(key)) addModelMap(windows.month.models, models);
		}
		for (const [key, map] of Object.entries(localized.dayHours)) {
			const targetDay = (byDayHour[key] ??= emptyRecord<HourBucket>());
			for (const [hKey, bucket] of Object.entries(map)) {
				const h = Number(hKey);
				if (Number.isInteger(h) && h >= 0 && h <= 23) {
					rhythm.hours[h] = (rhythm.hours[h] ?? 0) + bucket.total;
					addCount((targetDay[h] ??= emptyCount()), bucket);
				}
			}
		}
		if (localized.hours) {
			for (let h = 0; h < 24; h++) rhythm.hours[h] = (rhythm.hours[h] ?? 0) + (localized.hours[h] ?? 0);
		}
		if (activeDays.size > 0) {
			reviewSessions.push({
				...record.session,
				totals: recordTotals.allTime,
				models: localized.models,
				activeDays: activeDays.size,
			});
		}
	}

	let firstKey: string | undefined;
	for (const [key, bucket] of Object.entries(byDay)) {
		if (key > todayKey) continue;
		if (hasUsage(bucket) && (firstKey === undefined || key < firstKey)) firstKey = key;
		if (hasUsage(bucket)) {
			const weekday = weekdayOf(key);
			rhythm.weekdays[weekday] = (rhythm.weekdays[weekday] ?? 0) + bucket.total;
		}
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
			if (hasUsage(bucket)) {
				const weekday = weekdayOf(key);
				weekdays[weekday] = (weekdays[weekday] ?? 0) + bucket.total;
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
	const streaks = computeStreaks(byDay, todayKey, activityDayKeys);
	const modelsByPeriod = byPeriod((win) => plainRecord(win.models));
	const projectsByPeriod = byPeriod((win) => plainRecord(win.projects));

	return {
		allTime: summary.allTime,
		month: summary.month,
		week: summary.week,
		today: summary.today,
		models: plainRecord(windows.allTime.models),
		modelsByPeriod,
		projects: plainRecord(windows.allTime.projects),
		projectsByPeriod,
		streaks: { ...streaks, biggestSession },
		rhythm,
		rhythmByPeriod: byPeriod((win) => rhythmFor(win.keys)),
		todayHours: Array.from({ length: 24 }, (_, hour) => ({ hour, ...(byDayHour[todayKey]?.[hour] ?? emptyCount()) })),
		recentDays: monthKeys.map((date) => ({ date, ...(byDay[date] ?? emptyTotals()) })),
		yearDays: yearKeys.map(daySummary),
		allDays: allDaysKeys.map(daySummary),
		sessionsByPeriod: {
			...byPeriod((win) => Object.values(win.projects).reduce((sum, project) => sum + project.sessions, 0)),
			allTime: Object.values(windows.allTime.projects).reduce((sum, project) => sum + project.sessions, 0),
		},
		sessionReview: buildSessionReview(reviewSessions, now),
		sessions,
		updatedAt,
	};
}
