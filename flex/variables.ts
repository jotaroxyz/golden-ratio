import { compactTokens, formatCost, formatDuration, fullTokens } from "../format.ts";
import { emptyTotals, type UsageTotals } from "../session.ts";
import type { ProcessInfo } from "./processes.ts";
import type { UsageStats } from "./usage-aggregate.ts";

export type VariableContext = {
	stats: UsageStats;
	model?: string;
	provider?: string;
	project: string;
	cwd: string;
	sessionName?: string;
	sessionId?: string;
	session: UsageTotals;
	context?: { tokens: number | null; percent: number | null; window: number };
	gitBranch?: string;
	processes?: number;
	thinking?: string;
	startedAt: number;
	now?: Date;
	sessionCacheHit?: boolean;
};

const MONTH_FORMAT = new Intl.DateTimeFormat(undefined, { month: "long" });
const DATE_FORMAT = new Intl.DateTimeFormat(undefined);
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const amount = (totals: UsageTotals) => {
	let usage: string | undefined;
	let usage_short: string | undefined;
	let cost: string | undefined;
	let messages: string | undefined;
	return {
		get usage() { return usage ??= fullTokens(totals.total); },
		get usage_short() { return usage_short ??= compactTokens(totals.total); },
		get cost() { return cost ??= formatCost(totals.cost); },
		get messages() { return messages ??= totals.messages.toLocaleString("en-US"); },
	};
};

const lazyAmount = (totals: UsageTotals): (() => ReturnType<typeof amount>) => {
	let cached: ReturnType<typeof amount> | undefined;
	return () => (cached ??= amount(totals));
};

const buildContext = (context: VariableContext, now: Date) => {
	const allTime = lazyAmount(context.stats.allTime);
	const month = lazyAmount(context.stats.month);
	const week = lazyAmount(context.stats.week);
	const today = lazyAmount(context.stats.today);
	return {
		...context,
		now,
		elapsed: Math.max(0, now.getTime() - context.startedAt),
		get allTime() { return allTime(); },
		get month() { return month(); },
		get week() { return week(); },
		get today() { return today(); },
	};
};

type Ready = ReturnType<typeof buildContext>;

export const cacheHitRate = (stats: UsageStats): number | null => hitRate(stats.allTime);

const hitRate = (totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">): number | null => {
	const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
	return prompt > 0 ? totals.cacheRead / prompt : null;
};

const cacheHitPercent = (v: Ready): string => {
	const rate = v.sessionCacheHit ? hitRate(v.session) : cacheHitRate(v.stats);
	return rate === null ? "0%" : `${Math.round(rate * 100)}%`;
};

const VARIABLES: Array<[name: string, description: string, value: (v: Ready) => string]> = [
	["alltimeusage", "Total tokens ever recorded in your sessions", (v) => v.allTime.usage],
	["alltimeusage_short", "Same, compact (1.24M)", (v) => v.allTime.usage_short],
	["alltimecost", "All-time estimated cost", (v) => v.allTime.cost],
	["alltimemessages", "Total assistant messages recorded", (v) => v.allTime.messages],
	["monthlyusage", "Tokens in the last 30 days", (v) => v.month.usage],
	["monthlyusage_short", "Tokens in the last 30 days, compact", (v) => v.month.usage_short],
	["monthlycost", "Cost in the last 30 days", (v) => v.month.cost],
	["weeklyusage", "Tokens in the last 7 days", (v) => v.week.usage],
	["weeklyusage_short", "Tokens in the last 7 days, compact", (v) => v.week.usage_short],
	["weeklycost", "Cost in the last 7 days", (v) => v.week.cost],
	["dailyusage", "Tokens today", (v) => v.today.usage],
	["dailyusage_short", "Tokens today, compact", (v) => v.today.usage_short],
	["dailycost", "Cost today", (v) => v.today.cost],
	["sessionusage", "Tokens in the running session", (v) => fullTokens(v.session.total)],
	["sessionusage_short", "Tokens in the running session, compact", (v) => compactTokens(v.session.total)],
	["sessioncost", "Cost of the running session", (v) => formatCost(v.session.cost)],
	["sessions", "Total scanned session files", (v) => String(v.stats.sessions)],
	["model", "Current model id", (v) => v.model || "none"],
	["provider", "Current provider id", (v) => v.provider || "none"],
	["project", "Name of the working folder", (v) => v.project],
	["cwd", "Full working folder path", (v) => v.cwd],
	["session", "Session id", (v) => v.sessionId || ""],
	["sessionname", "Session name, if one was set", (v) => v.sessionName || ""],
	["thinking", "Thinking level", (v) => v.thinking || "off"],
	["processes", "Running Pi windows", (v) => String(v.processes ?? 1)],
	["gitbranch", "Current git branch, or the short commit when detached", (v) => v.gitBranch || ""],
	["monthname", "Current month name", (v) => MONTH_FORMAT.format(v.now)],
	["cachehitpercent", "Share of this session's prompt tokens read from the cache", cacheHitPercent],
	["streak", "Current consecutive active-day streak (e.g. 12d)", (v) => `${v.stats.streaks?.current ?? 0}d`],
	["longeststreak", "Longest consecutive active-day streak", (v) => `${v.stats.streaks?.longest ?? 0}d`],
	["contextpercent", "Context window used, in percent", (v) => v.context?.percent != null ? `${Math.round(v.context.percent)}%` : ""],
	["contexttokens", "Context tokens in use", (v) => v.context?.tokens != null ? fullTokens(v.context.tokens) : ""],
	["contextwindow", "Context window size", (v) => v.context && v.context.window > 0 ? compactTokens(v.context.window) : ""],
	["elapsed", "Time since this Pi session started", (v) => formatDuration(v.elapsed)],
	["date", "Today's date", (v) => DATE_FORMAT.format(v.now)],
	["time", "Current local time", (v) => TIME_FORMAT.format(v.now)],
];

export const VARIABLE_INFO = VARIABLES.map(([name, description]) => ({ name, description }));

export function processVariableContext(info: ProcessInfo, stats: UsageStats, processes: number): VariableContext {
	return {
		stats,
		model: info.model,
		provider: info.provider,
		project: info.project,
		cwd: info.cwd,
		sessionName: info.sessionName,
		sessionId: info.sessionId,
		session: {
			...emptyTotals(),
			input: info.sessionCache?.input ?? 0,
			cacheRead: info.sessionCache?.cacheRead ?? 0,
			cacheWrite: info.sessionCache?.cacheWrite ?? 0,
			total: info.sessionTokens,
			cost: info.sessionCost,
		},
		context: {
			tokens: info.contextTokens ?? null,
			percent: info.contextPercent,
			window: info.contextWindow ?? 0,
		},
		gitBranch: info.branch,
		processes,
		thinking: info.thinking,
		startedAt: info.startedAt,
		sessionCacheHit: true,
	};
}

export function buildVariables(context: VariableContext, names?: Iterable<string>): Record<string, string> {
	const ready = buildContext(context, context.now ?? new Date());
	const only = names ? new Set(names) : undefined;
	const variables: Record<string, string> = {};
	for (const [name, , value] of VARIABLES) {
		if (only && !only.has(name)) continue;
		let cached: string | undefined;
		Object.defineProperty(variables, name, {
			enumerable: true,
			configurable: true,
			get: () => (cached ??= value(ready)),
		});
	}
	return variables;
}
