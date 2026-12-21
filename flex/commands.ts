import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import { contributeSettings } from "../settings.ts";
import type { FlexCoordinator } from "./activity-service.ts";
import { isValidClientId } from "./config.ts";
import type { PresenceState } from "./processes.ts";
import { showUsage } from "./view.ts";
import type { UsageStats } from "./usage-aggregate.ts";

const SUBCOMMANDS = ["open", "panel", "web", "usage", "stats", "on", "off", "status", "reconnect", "refresh", "widget", "help"] as const;

const WIDGET_ACTION: Record<string, "on" | "off" | "key"> = { on: "on", enable: "on", off: "off", disable: "off", key: "key", regenerate: "key" };

const ENTRIES: [string, string][] = [
	["Usage and presence settings", "open"],
	["Usage totals", "usage"],
	["Enable Discord presence", "on"],
	["Disable Discord presence", "off"],
	["Presence status", "status"],
	["Reconnect Discord presence", "reconnect"],
	["Refresh usage", "refresh"],
	["Widget endpoint", "widget"],
	["Enable widget endpoint", "widget on"],
	["Disable widget endpoint", "widget off"],
	["Rotate widget key", "widget key"],
];

const isInteractive = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";

export interface FlexCommandDeps {
	coordinator: FlexCoordinator;
}

export function registerFlexSettings(pi: ExtensionAPI, deps: FlexCommandDeps): void {
	const { coordinator } = deps;
	const describeStatus = (stats: UsageStats): string => {
		const config = coordinator.config();
		const { processes, chosen } = coordinator.selection();
		const state: PresenceState = chosen?.pid === process.pid ? coordinator.presencePublicState() : chosen?.presence ?? "off";
		const client = config.presence.clientId ? `app ${config.presence.clientId}` : "no app id";
		const windows = `${processes.length} pi ${processes.length === 1 ? "process" : "processes"}`;
		return [
			`presence ${state} (${client}, every ${config.presence.updateIntervalSec}s)`,
			`source ${config.source} (${windows})`,
			`usage ${compactTokens(stats.allTime.total)} tokens / ${formatCost(stats.allTime.cost)} · ${stats.sessions} sessions`,
			`scanned ${clockTime(new Date(stats.updatedAt))}`,
			coordinator.widgetStatusText(),
		].join(" · ");
	};

	const getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
		const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix.toLowerCase()));
		return items.length ? items.map((value) => ({ value, label: value })) : null;
	};

	const handler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		coordinator.adoptContext(ctx);
		const [first, second] = args.trim().split(/\s+/).filter(Boolean);
		const sub = (first || "open").toLowerCase();
		const show = async (): Promise<void> => {
			await showUsage(ctx, await coordinator.usageStats(), coordinator.config(), coordinator.presencePublicState());
		};

		switch (sub) {
			case "open":
			case "panel":
			case "web":
				return isInteractive(ctx) ? await coordinator.openPanel(ctx) : await show();
			case "usage":
			case "stats":
				return await show();
			case "on":
			case "off": {
				const enabled = sub === "on";
				await coordinator.setPresenceEnabled(enabled);
				if (enabled && !isValidClientId(coordinator.config().presence.clientId)) {
					ctx.ui.notify("flex: set a Discord application id first", "warning");
					return isInteractive(ctx) ? await coordinator.openPanel(ctx) : undefined;
				}
				return ctx.ui.notify(`flex: presence ${coordinator.presencePublicState()}`, "info");
			}
			case "reconnect":
				await coordinator.reconnectPresence();
				return ctx.ui.notify(`flex: presence ${coordinator.presencePublicState()}`, "info");
			case "refresh":
				coordinator.invalidateUsage();
				await coordinator.syncPresence(true);
				return ctx.ui.notify(`flex: rescanning sessions · ${describeStatus(await coordinator.usageStats())}`, "info");
			case "status":
				return ctx.ui.notify(describeStatus(await coordinator.usageStats()), "info");
			case "widget": {
				const action = second ? WIDGET_ACTION[second.toLowerCase()] : undefined;
				if (action === "on" || action === "off") {
					await coordinator.setWidgetEnabled(action === "on");
					const message = action === "on"
						? `flex: ${coordinator.widgetStatusText()} · tunnel port ${coordinator.config().widget.port} and paste the https URL into the widget site`
						: "flex: widget off";
					ctx.ui.notify(message, "info");
				} else if (action === "key") {
					await coordinator.rotateWidgetKey();
					ctx.ui.notify(`flex: widget key rotated · ${coordinator.widgetStatusText()}`, "info");
				} else {
					ctx.ui.notify(`flex: ${coordinator.widgetStatusText()} · tunnel port ${coordinator.config().widget.port} (cloudflared/ngrok) and use the same path with ?key=`, "info");
				}
				return;
			}
			case "help":
				return ctx.ui.notify("/gr flex · /gr flex usage · /gr flex on|off · /gr flex status · /gr flex reconnect · /gr flex refresh · /gr flex widget on|off|key", "info");
			default:
				return ctx.ui.notify(`flex: unknown "${first || "open"}" · try /gr flex help`, "warning");
		}
	};

	contributeSettings(pi, [{
		id: "flex",
		label: "flex",
		run: handler,
		getArgumentCompletions,
		open: async (ctx) => {
			const choice = await ctx.ui.select("flex", ENTRIES.map(([label]) => label));
			const selected = ENTRIES.find(([label]) => label === choice);
			if (selected) await handler(selected[1], ctx);
		},
	}]);
}
