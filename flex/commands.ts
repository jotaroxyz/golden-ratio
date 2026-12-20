import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import { contributeSettings } from "../settings.ts";
import type { FlexCoordinator } from "./activity-service.ts";
import { isValidClientId } from "./config.ts";
import type { PanelController } from "./panel-controller.ts";
import type { PresenceState } from "./processes.ts";
import { showUsage } from "./view.ts";
import type { UsageStats } from "./usage-aggregate.ts";

const SUBCOMMANDS = ["open", "panel", "web", "usage", "stats", "on", "off", "status", "reconnect", "refresh", "widget", "help"] as const;

const isInteractive = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";

const WIDGET_ACTION: Record<string, "on" | "off" | "key"> = {
  on: "on", enable: "on", off: "off", disable: "off", key: "key", regenerate: "key",
};

export interface FlexCommandDeps {
  coordinator: FlexCoordinator;
  panel: PanelController;
}

export function registerFlexSettings(pi: ExtensionAPI, deps: FlexCommandDeps): void {
  const { coordinator, panel } = deps;

  const describeStatus = (stats: UsageStats): string => {
    const config = coordinator.config();
    const { processes, chosen } = coordinator.selection();
    const local = chosen?.pid === process.pid;
    const state: PresenceState = local ? coordinator.presencePublicState() : chosen?.presence ?? "off";
    const client = config.presence.clientId ? `app ${config.presence.clientId}` : "no app id";
    const windows = `${processes.length} pi ${processes.length === 1 ? "process" : "processes"}`;
    return `presence ${state} (${client}, every ${config.presence.updateIntervalSec}s) · source ${config.source} (${windows}) · usage ${compactTokens(stats.allTime.total)} tokens / ${formatCost(stats.allTime.cost)} · ${stats.sessions} sessions · scanned ${clockTime(new Date(stats.updatedAt))} · ${coordinator.widgetStatusText()}`;
  };

  const command = {
    description: "Usage and Discord presence",
    entries: [
      { label: "Usage and presence settings", args: "open" },
      { label: "Usage totals", args: "usage" },
      { label: "Enable Discord presence", args: "on" },
      { label: "Disable Discord presence", args: "off" },
      { label: "Presence status", args: "status" },
      { label: "Reconnect Discord presence", args: "reconnect" },
      { label: "Refresh usage", args: "refresh" },
      { label: "Widget endpoint", args: "widget" },
      { label: "Enable widget endpoint", args: "widget on" },
      { label: "Disable widget endpoint", args: "widget off" },
      { label: "Rotate widget key", args: "widget key" },
    ],
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const items = SUBCOMMANDS.filter((name) => name.startsWith(prefix.toLowerCase()));
      return items.length ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      coordinator.adoptContext(ctx);
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] || "open";
      const arg = parts[1]?.toLowerCase();
      switch (sub.toLowerCase()) {
        case "open":
        case "panel":
        case "web":
          if (isInteractive(ctx)) {
            await panel.open(ctx);
            return;
          }
          await showUsage(ctx, await coordinator.usageStats(), coordinator.config(), coordinator.presencePublicState());
          return;
        case "usage":
        case "stats":
          await showUsage(ctx, await coordinator.usageStats(), coordinator.config(), coordinator.presencePublicState());
          return;
        case "on":
        case "off": {
          const enabled = sub.toLowerCase() === "on";
          await coordinator.setPresenceEnabled(enabled);
          if (enabled && !isValidClientId(coordinator.config().presence.clientId)) {
            ctx.ui.notify("flex: set a Discord application id first", "warning");
            if (isInteractive(ctx)) await panel.open(ctx);
            return;
          }
          const state = coordinator.presenceClientState() ?? (enabled ? "starting" : "off");
          ctx.ui.notify(`flex: presence ${state}`, "info");
          return;
        }
        case "reconnect":
          await coordinator.reconnectPresence();
          ctx.ui.notify(`flex: presence ${coordinator.presencePublicState()}`, "info");
          return;
        case "refresh":
          coordinator.invalidateUsage();
          await coordinator.syncPresence(true);
          ctx.ui.notify(`flex: rescanning sessions · ${describeStatus(await coordinator.usageStats())}`, "info");
          return;
        case "status":
          ctx.ui.notify(describeStatus(await coordinator.usageStats()), "info");
          return;
        case "widget": {
          const action = arg ? WIDGET_ACTION[arg] : undefined;
          if (action === "on") {
            await coordinator.setWidgetEnabled(true);
            ctx.ui.notify(`flex: ${coordinator.widgetStatusText()} · tunnel port ${coordinator.config().widget.port} and paste the https URL into the widget site`, "info");
          } else if (action === "off") {
            await coordinator.setWidgetEnabled(false);
            ctx.ui.notify("flex: widget off", "info");
          } else if (action === "key") {
            await coordinator.rotateWidgetKey();
            ctx.ui.notify(`flex: widget key rotated · ${coordinator.widgetStatusText()}`, "info");
          } else {
            ctx.ui.notify(`flex: ${coordinator.widgetStatusText()} · tunnel port ${coordinator.config().widget.port} (cloudflared/ngrok) and use the same path with ?key=`, "info");
          }
          return;
        }
        case "help":
          ctx.ui.notify("/gr flex · /gr flex usage · /gr flex on|off · /gr flex status · /gr flex reconnect · /gr flex refresh · /gr flex widget on|off|key", "info");
          return;
        default:
          ctx.ui.notify(`flex: unknown "${sub}" · try /gr flex help`, "warning");
      }
    },
  };

  contributeSettings(pi, [{
    id: "flex",
    label: "flex",
    run: command.handler,
    getArgumentCompletions: command.getArgumentCompletions,
    open: async (ctx) => {
      const choice = await ctx.ui.select("flex", command.entries.map((entry) => entry.label));
      const selected = command.entries.find((entry) => entry.label === choice);
      if (selected) await command.handler(selected.args, ctx);
    },
  }]);
}
