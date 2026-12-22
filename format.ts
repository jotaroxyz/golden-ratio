import { interpolateTemplate } from "./flex/web/client/format.js";

export { clockTime, compactTokens, dateKey, formatCost, formatDuration, fullTokens } from "./flex/web/client/format.js";

const padDate = (value: number): string => String(value).padStart(2, "0");

/** Enumerate distinct civil-date labels ending at the local date of `now`; calendar arithmetic runs in UTC so date-line skips cannot duplicate labels. */
export const recentDateKeys = (count: number, now = new Date()): string[] => {
  const length = Math.max(0, Math.trunc(count));
  if (length === 0) return [];
  const first = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - length + 1);
  return Array.from({ length }, (_, index) => {
    const day = new Date(first + index * 86_400_000);
    return `${day.getUTCFullYear()}-${padDate(day.getUTCMonth() + 1)}-${padDate(day.getUTCDate())}`;
  });
};

export const renderTemplate = (template: string, variables: Record<string, string>): string =>
  interpolateTemplate(template, variables, { trimFallback: true, truthyValue: true });
