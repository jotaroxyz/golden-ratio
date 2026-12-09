import { isRecord } from "./runtime.ts";

export type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	total: number;
	cost: number;
	messages: number;
};

export type UsageCount = Pick<UsageTotals, "total" | "cost" | "messages">;

export const emptyCount = (): UsageCount => ({ total: 0, cost: 0, messages: 0 });

export function addCount(target: UsageCount, source: UsageCount): void {
	target.total += source.total;
	target.cost += source.cost;
	target.messages += source.messages;
}

export type UsageValues = {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	reasoning?: unknown;
	totalTokens?: unknown;
	cost?: unknown;
};

export const TOOL_RESULT_ROLE = "toolResult";
const amount = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

export const emptyTotals = (): UsageTotals => ({
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0,
});

export const isUsageCount = (value: unknown): value is UsageCount =>
	isRecord(value) && ["total", "cost", "messages"].every((key) => typeof value[key] === "number");

export const isUsageTotals = (value: unknown): value is UsageTotals =>
	isRecord(value) && Object.keys(emptyTotals()).every((key) => typeof value[key] === "number");

export const usageTotal = (usage: UsageValues): number =>
	typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
		? usage.totalTokens
		: amount(usage.input) + amount(usage.output) + amount(usage.cacheRead) + amount(usage.cacheWrite);

export const usageCost = (usage: UsageValues): number => amount(isRecord(usage.cost) ? usage.cost.total : undefined);

export function addUsage(target: UsageTotals, usage: UsageValues): void {
	target.input += amount(usage.input);
	target.output += amount(usage.output);
	target.cacheRead += amount(usage.cacheRead);
	target.cacheWrite += amount(usage.cacheWrite);
	target.reasoning += amount(usage.reasoning);
	target.total += usageTotal(usage);
	target.cost += usageCost(usage);
	target.messages++;
}

export function entryUsage(entry: unknown): { usage: UsageValues; model: string } | undefined {
	if (!isRecord(entry)) return;
	let source: Record<string, unknown> | undefined;
	if (entry.type === "message") {
		const message = entry.message;
		if (isRecord(message) && (message.role === "assistant" || message.role === TOOL_RESULT_ROLE)) source = message;
	} else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
		source = entry;
	}
	if (!source || !isRecord(source.usage)) return;
	const model = typeof source.model === "string" ? source.model : "";
	const provider = typeof source.provider === "string" ? source.provider : "";
	return { usage: source.usage, model: model ? (provider ? `${provider}/${model}` : model) : "unknown" };
}

export const isDelegatedUsage = (entry: Record<string, unknown>): boolean =>
	(entry.type === "message" && isRecord(entry.message) && entry.message.role === TOOL_RESULT_ROLE)
	|| (entry.type === "usage" && (entry.kind === "subagent" || entry.kind === "subagent-summary"));

export function transcriptTotals(entries: Iterable<unknown>): UsageTotals {
	const totals = emptyTotals();
	for (const entry of entries) {
		const found = entryUsage(entry);
		if (found) addUsage(totals, found.usage);
	}
	return totals;
}
