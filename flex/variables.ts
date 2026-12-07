import { compactTokens, formatCost, formatElapsed, fullTokens, clockTime, renderTemplate } from "./format.ts";
import { gitBranch } from "./runtime.ts";
import type { UsageTotals } from "./totals.ts";
import type { UsageStats } from "./usage.ts";

export { gitBranch };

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

function cacheHitPercent(stats: UsageStats): string {
	const prompt = stats.allTime.input + stats.allTime.cacheRead;
	return prompt > 0 ? `${Math.round((stats.allTime.cacheRead / prompt) * 100)}%` : "0%";
}

/** resolves variables; unknown names use their fallback or an empty string. */
export const render = renderTemplate;

export function buildVariables(context: VariableContext): Record<string, string> {
	const { stats, session } = context;
	const now = context.now ?? new Date();
	const elapsed = Math.max(0, now.getTime() - context.startedAt);
	const allTime = amount(stats.allTime);
	const month = amount(stats.month);
	const week = amount(stats.week);
	const today = amount(stats.today);
	const vars: Record<string, string> = {
		alltime: allTime.usage,
		alltimeusage: allTime.usage,
		alltimeusage_short: allTime.usage_short,
		alltimecost: allTime.cost,
		alltimemessages: allTime.messages,
		monthly: month.usage,
		monthlyusage: month.usage,
		monthlyusage_short: month.usage_short,
		monthlycost: month.cost,
		weekly: week.usage,
		weeklyusage: week.usage,
		weeklyusage_short: week.usage_short,
		weeklycost: week.cost,
		daily: today.usage,
		dailyusage: today.usage,
		dailyusage_short: today.usage_short,
		dailycost: today.cost,
		sessionusage: fullTokens(session.total),
		sessionusage_short: compactTokens(session.total),
		sessioncost: formatCost(session.cost),
		sessions: String(stats.sessions),
		model: context.model || "none",
		provider: context.provider || "none",
		project: context.project,
		cwd: context.cwd,
		session: context.sessionId || "",
		sessionname: context.sessionName || "",
		thinking: context.thinking || "off",
		processes: String(context.processes ?? 1),
		gitbranch: context.gitBranch || "",
		monthname: now.toLocaleDateString(undefined, { month: "long" }),
		cachehitpercent: cacheHitPercent(stats),
		streak: `${stats.streaks?.current ?? 0}d`,
		longeststreak: `${stats.streaks?.longest ?? 0}d`,
		contextpercent: context.context?.percent != null ? `${Math.round(context.context.percent)}%` : "?",
		contexttokens: context.context?.tokens != null ? fullTokens(context.context.tokens) : "?",
		contextwindow: context.context && context.context.window > 0 ? compactTokens(context.context.window) : "?",
		date: now.toLocaleDateString(),
		time: clockTime(now),
		elapsed: formatElapsed(elapsed),
	};
	return vars;
}

export const VARIABLE_INFO: Array<{ name: string; description: string }> = [
	{ name: "alltime", description: "Alias of alltimeusage" },
	{ name: "alltimeusage", description: "Total tokens ever recorded in your sessions" },
	{ name: "alltimeusage_short", description: "Same, compact (1.24M)" },
	{ name: "alltimecost", description: "All-time estimated cost" },
	{ name: "alltimemessages", description: "Total assistant messages recorded" },
	{ name: "monthly", description: "Alias of monthlyusage" },
	{ name: "monthlyusage", description: "Tokens in the last 30 days" },
	{ name: "monthlyusage_short", description: "Tokens in the last 30 days, compact" },
	{ name: "monthlycost", description: "Cost in the last 30 days" },
	{ name: "weekly", description: "Alias of weeklyusage" },
	{ name: "weeklyusage", description: "Tokens in the last 7 days" },
	{ name: "weeklyusage_short", description: "Tokens in the last 7 days, compact" },
	{ name: "weeklycost", description: "Cost in the last 7 days" },
	{ name: "daily", description: "Alias of dailyusage" },
	{ name: "dailyusage", description: "Tokens today" },
	{ name: "dailyusage_short", description: "Tokens today, compact" },
	{ name: "dailycost", description: "Cost today" },
	{ name: "sessionusage", description: "Tokens in the running session" },
	{ name: "sessionusage_short", description: "Tokens in the running session, compact" },
	{ name: "sessioncost", description: "Cost of the running session" },
	{ name: "sessions", description: "Total scanned session files" },
	{ name: "model", description: "Current model id" },
	{ name: "provider", description: "Current provider id" },
	{ name: "project", description: "Name of the working folder" },
	{ name: "cwd", description: "Full working folder path" },
	{ name: "session", description: "Session id" },
	{ name: "sessionname", description: "Session name, if one was set" },
	{ name: "thinking", description: "Thinking level" },
	{ name: "processes", description: "Running Pi windows" },
	{ name: "gitbranch", description: "Current git branch, or the short commit when detached" },
	{ name: "monthname", description: "Current month name" },
	{ name: "cachehitpercent", description: "All-time share of prompt tokens read from the cache" },
	{ name: "streak", description: "Current consecutive active-day streak (e.g. 12d)" },
	{ name: "longeststreak", description: "Longest consecutive active-day streak" },
	{ name: "contextpercent", description: "Context window used, in percent" },
	{ name: "contexttokens", description: "Context tokens in use" },
	{ name: "contextwindow", description: "Context window size" },
	{ name: "elapsed", description: "Time since this Pi session started" },
	{ name: "date", description: "Today's date" },
	{ name: "time", description: "Current local time" },
];
