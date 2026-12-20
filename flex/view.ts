import type { ExtensionCommandContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { FlexConfig } from "./config.ts";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import type { PresenceState } from "./processes.ts";
import type { UsageTotals } from "../session.ts";
import type { UsageStats } from "./usage-aggregate.ts";
import { WIDGET_PATH } from "./widget.ts";

const PRESENCE_META: Record<PresenceState, { text: string; color: ThemeColor }> = {
	off: { text: "presence off", color: "warning" },
	connecting: { text: "presence connecting", color: "warning" },
	connected: { text: "presence connected", color: "success" },
	error: { text: "presence error", color: "error" },
};

type TableRow = { label: string; totals: UsageTotals };

const rows = (stats: UsageStats): TableRow[] => [
	{ label: "today", totals: stats.today },
	{ label: "7 days", totals: stats.week },
	{ label: "30 days", totals: stats.month },
	{ label: "all time", totals: stats.allTime },
];

const topModels = (stats: UsageStats, count = 6) =>
	Object.entries(stats.models)
		.sort((a, b) => b[1].total - a[1].total)
		.slice(0, count);

export function usageText(stats: UsageStats, config: FlexConfig, presence: PresenceState): string {
	const lines = [
		`flex · ${stats.sessions} sessions · updated ${clockTime(new Date(stats.updatedAt))}`,
		...rows(stats).map(
			(row) => `${row.label.padEnd(9)} ${compactTokens(row.totals.total).padStart(8)} ${formatCost(row.totals.cost)}`,
		),
	];
	const models = topModels(stats);
	if (models.length) lines.push("", ...models.map(([name, model]) => `${name} ${compactTokens(model.total)} ${formatCost(model.cost)}`));
	lines.push("", `${PRESENCE_META[presence].text} · ${config.presence.enabled ? `interval ${config.presence.updateIntervalSec}s` : "disabled"}`);
	if (config.widget.enabled) lines.push(`widget endpoint · 127.0.0.1:${config.widget.port}${WIDGET_PATH}`);
	return lines.join("\n");
}

function usageLines(stats: UsageStats, config: FlexConfig, presence: PresenceState, theme: Theme): string[] {
	const title = theme.fg("accent", theme.bold("flex"));
	const meta = theme.fg("dim", `${stats.sessions} sessions · updated ${clockTime(new Date(stats.updatedAt))}`);
	const header = `${theme.fg("muted", "period".padEnd(10))}${theme.fg("muted", "tokens".padStart(10))}${theme.fg("muted", "cost".padStart(10))}`;
	const table = rows(stats).map((row) => {
		const label = row.label.padEnd(10);
		return (
			(theme.fg("text", label) + theme.fg("accent", compactTokens(row.totals.total).padStart(10))) +
			theme.fg("muted", formatCost(row.totals.cost).padStart(10))
		);
	});
	const models = topModels(stats);
	const modelLines = models.length
		? [theme.fg("muted", "top models"), ...models.map(([name, model]) => {
			const nameWidth = 34;
			const clipped = name.length > nameWidth ? `${name.slice(0, nameWidth - 1)}…` : name.padEnd(nameWidth);
			return theme.fg("text", clipped) + theme.fg("accent", compactTokens(model.total).padStart(8)) + theme.fg("muted", formatCost(model.cost).padStart(9));
		})]
		: [];
	const presenceMeta = PRESENCE_META[presence];
	const footer = [
		theme.fg(presenceMeta.color, presenceMeta.text),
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
			const close = () => done(undefined);
			const lines = usageLines(stats, config, presence, theme);
			return {
				render: (width: number) => lines.map((line) => truncateToWidth(line, width)),
				invalidate: () => {},
				handleInput: (data: string) => {
					if (matchesKey(data, "escape") || matchesKey(data, "return")) close();
				},
			};
		},
		{ overlay: true, overlayOptions: { width: 76 } },
	);
}
