import type { ExtensionCommandContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { FlexConfig } from "./config.ts";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import type { PresenceState } from "./processes.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { WIDGET_PATH } from "./widget.ts";

const PRESENCE_META: Record<PresenceState, [string, ThemeColor]> = {
	off: ["presence off", "warning"],
	connecting: ["presence connecting", "warning"],
	connected: ["presence connected", "success"],
	error: ["presence error", "error"],
};
const PERIODS = [["today", "today"], ["7 days", "week"], ["30 days", "month"], ["all time", "allTime"]] as const;
const rows = (stats: UsageStats) =>
	PERIODS.map(([label, key]) => [label, stats[key]] as const);
const topModels = (stats: UsageStats, count = 6) =>
	Object.entries(stats.models)
		.sort((a, b) => b[1].total - a[1].total)
		.slice(0, count);

export function usageText(stats: UsageStats, config: FlexConfig, presence: PresenceState): string {
	const lines = [
		`flex · ${stats.sessions} sessions · updated ${clockTime(new Date(stats.updatedAt))}`,
		...rows(stats).map(([label, totals]) =>
			`${label.padEnd(9)} ${compactTokens(totals.total).padStart(8)} ${formatCost(totals.cost)}`),
	];
	const models = topModels(stats);
	if (models.length) lines.push("", ...models.map(([name, model]) => `${name} ${compactTokens(model.total)} ${formatCost(model.cost)}`));
	const [text] = PRESENCE_META[presence];
	const interval = config.presence.enabled ? `interval ${config.presence.updateIntervalSec}s` : "disabled";
	lines.push("", `${text} · ${interval}`);
	if (config.widget.enabled) lines.push(`widget endpoint · 127.0.0.1:${config.widget.port}${WIDGET_PATH}`);
	return lines.join("\n");
}

function usageLines(stats: UsageStats, config: FlexConfig, presence: PresenceState, theme: Theme): string[] {
	const title = theme.fg("accent", theme.bold("flex"));
	const meta = theme.fg("dim", `${stats.sessions} sessions · updated ${clockTime(new Date(stats.updatedAt))}`);
	const header = theme.fg("muted", "period".padEnd(10))
		+ theme.fg("muted", "tokens".padStart(10))
		+ theme.fg("muted", "cost".padStart(10));
	const table = rows(stats).map(([label, totals]) =>
		theme.fg("text", label.padEnd(10))
		+ theme.fg("accent", compactTokens(totals.total).padStart(10))
		+ theme.fg("muted", formatCost(totals.cost).padStart(10)));
	const models = topModels(stats);
	const modelLines = models.length
		? [theme.fg("muted", "top models"), ...models.map(([name, model]) =>
			theme.fg("text", name.length > 34 ? `${name.slice(0, 33)}…` : name.padEnd(34))
			+ theme.fg("accent", compactTokens(model.total).padStart(8))
			+ theme.fg("muted", formatCost(model.cost).padStart(9)))]
		: [];
	const [presenceText, presenceColor] = PRESENCE_META[presence];
	const footer = [
		theme.fg(presenceColor, presenceText),
		theme.fg("dim", config.presence.enabled ? `every ${config.presence.updateIntervalSec}s` : "disabled"),
		...(config.widget.enabled ? [theme.fg("dim", `widget :${config.widget.port}`)] : []),
		theme.fg("dim", "/gr flex opens the panel"),
	].join(theme.fg("dim", " · "));
	return [
		`${title} ${theme.fg("dim", "usage")}`,
		meta,
		"",
		header,
		...table,
		...(modelLines.length ? ["", ...modelLines] : []),
		"",
		footer,
		theme.fg("dim", "esc close"),
	];
}

export async function showUsage(
	ctx: ExtensionCommandContext,
	stats: UsageStats,
	config: FlexConfig,
	presence: PresenceState,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(usageText(stats, config, presence).replace(/\n+/g, " · "), "info");
		return;
	}
	await ctx.ui.custom<undefined>(
		(_tui, theme, _keybindings, done) => {
			const lines = usageLines(stats, config, presence, theme);
			let lastWidth = -1;
			let rendered: string[] = [];
			return {
				render: (width: number) => {
					if (width !== lastWidth) {
						lastWidth = width;
						rendered = lines.map((line) => truncateToWidth(line, width));
					}
					return rendered;
				},
				invalidate: () => {},
				handleInput: (data: string) => {
					if (matchesKey(data, "escape") || matchesKey(data, "return")) done(undefined);
				},
			};
		},
		{ overlay: true, overlayOptions: { width: 76 } },
	);
}
