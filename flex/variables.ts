import { compactTokens, formatCost, formatDuration, fullTokens, clockTime } from "../format.ts";
import type { UsageTotals } from "../session.ts";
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
};

const amount = (totals: UsageTotals) => ({
	usage: fullTokens(totals.total),
	usage_short: compactTokens(totals.total),
	cost: formatCost(totals.cost),
	messages: totals.messages.toLocaleString("en-US"),
});

const buildContext = (context: VariableContext, now: Date) => ({
	...context,
	now,
	elapsed: Math.max(0, now.getTime() - context.startedAt),
	allTime: amount(context.stats.allTime),
	month: amount(context.stats.month),
	week: amount(context.stats.week),
	today: amount(context.stats.today),
});

type Ready = ReturnType<typeof buildContext>;

export const cacheHitRate = (stats: UsageStats): number | null => {
	const prompt = stats.allTime.input + stats.allTime.cacheRead + stats.allTime.cacheWrite;
	return prompt > 0 ? stats.allTime.cacheRead / prompt : null;
};

const cacheHitPercent = (stats: UsageStats): string => {
	const rate = cacheHitRate(stats);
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
	["monthname", "Current month name", (v) => v.now.toLocaleDateString(undefined, { month: "long" })],
	["cachehitpercent", "All-time share of prompt tokens read from the cache", (v) => cacheHitPercent(v.stats)],
	["streak", "Current consecutive active-day streak (e.g. 12d)", (v) => `${v.stats.streaks?.current ?? 0}d`],
	["longeststreak", "Longest consecutive active-day streak", (v) => `${v.stats.streaks?.longest ?? 0}d`],
	["contextpercent", "Context window used, in percent", (v) => v.context?.percent != null ? `${Math.round(v.context.percent)}%` : ""],
	["contexttokens", "Context tokens in use", (v) => v.context?.tokens != null ? fullTokens(v.context.tokens) : ""],
	["contextwindow", "Context window size", (v) => v.context && v.context.window > 0 ? compactTokens(v.context.window) : ""],
	["elapsed", "Time since this Pi session started", (v) => formatDuration(v.elapsed)],
	["date", "Today's date", (v) => v.now.toLocaleDateString()],
	["time", "Current local time", (v) => clockTime(v.now)],
];

export const VARIABLE_INFO = VARIABLES.map(([name, description]) => ({ name, description }));

export function buildVariables(context: VariableContext): Record<string, string> {
	const ready = buildContext(context, context.now ?? new Date());
	return Object.fromEntries(VARIABLES.map(([name, , value]) => [name, value(ready)]));
}
