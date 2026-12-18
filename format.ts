import {
	clockTime,
	compactTokens,
	dateKey,
	formatCost,
	formatDuration,
	fullTokens,
	interpolateTemplate,
} from "./flex/web/client/format.js";

export { clockTime, compactTokens, dateKey, formatCost, formatDuration, fullTokens };

export function recentDateKeys(count: number, now = new Date()): string[] {
	return Array.from({ length: count }, (_, index) =>
		dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + index + 1)));
}

export const renderTemplate = (template: string, variables: Record<string, string>): string =>
	interpolateTemplate(template, variables, { trimFallback: true, truthyValue: true });
