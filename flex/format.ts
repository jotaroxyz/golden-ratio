export const fullTokens = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 0 });

export function compactTokens(value: number): string {
	const magnitude = Math.abs(value);
	for (const [scale, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "k"]] as const) {
		if (magnitude >= scale) return `${Number((value / scale).toFixed(scale === 1e3 ? 1 : 2))}${suffix}`;
	}
	return fullTokens(value);
}

export function formatCost(value: number): string {
	if (!value) return "$0";
	const magnitude = Math.abs(value);
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: magnitude >= 1000 || magnitude < 0.01 ? 0 : 2,
		maximumFractionDigits: magnitude >= 1000 ? 0 : magnitude < 0.01 ? 6 : 2,
	})}`;
}

export const dateKey = (date: Date): string =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export function recentDateKeys(count: number, now = new Date()): string[] {
	return Array.from({ length: count }, (_, index) =>
		dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + index + 1)));
}

export const clockTime = (date: Date): string =>
	date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

export function formatDuration(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
	const minutes = Math.floor(seconds % 3600 / 60);
	return `${Math.floor(seconds / 3600)}h${minutes ? ` ${minutes}m` : ""}`;
}

export const renderTemplate = (template: string, variables: Record<string, string>): string =>
	template.replace(/\{\{\s*([^{}|]+?)(?:\|([^{}]*))?\s*\}\}/g, (_match, name: string, fallback?: string) =>
		variables[name.trim().toLowerCase()] || fallback?.trim() || "");
