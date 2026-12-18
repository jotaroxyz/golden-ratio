import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatCost } from "../format.ts";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const formatted = (value: number): string => Math.round(value).toLocaleString("en-US");

export function contextUsage(ctx: ExtensionContext): { tokens: string; percent: string; limit: string } {
  const usage = ctx.getContextUsage();
  const tokens = usage?.tokens;
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
  return {
    tokens: finite(tokens) ? formatted(tokens) : "?",
    percent: finite(usage?.percent) ? usage.percent.toFixed(1) : "?",
    limit: finite(contextWindow) && contextWindow > 0 ? formatted(contextWindow) : "",
  };
}

export function contextLabel(ctx: ExtensionContext): string {
  const { tokens, limit } = contextUsage(ctx);
  return limit ? `${tokens}/${limit} ctx` : tokens === "?" ? "" : `${tokens} ctx`;
}

export function sidebarContext(ctx: ExtensionContext, cost: number): string {
  const { tokens, percent } = contextUsage(ctx);
  return `${percent}% (${tokens}) ${formatCost(cost)}`;
}
