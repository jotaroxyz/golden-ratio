import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { clockTime, compactTokens, formatCost } from "../format.ts";
import { contributeSettings } from "../settings.ts";
import type { SessionFacts } from "../session-facts.ts";
import type { FlexActivity } from "./activity-service.ts";
import { isValidClientId, sanitizeConfig, withGeneratedWidgetKey } from "./config.ts";
import type { PanelController } from "./panel-controller.ts";
import { selectProcess, type PresenceState } from "./processes.ts";
import type { PresenceService } from "./presence-service.ts";
import { showUsage } from "./view.ts";
import type { WidgetService } from "./widget-service.ts";
import type { UsageStats } from "./usage-aggregate.ts";

const SUBCOMMANDS = ["open", "panel", "web", "usage", "stats", "on", "off", "status", "reconnect", "refresh", "widget", "help"] as const;

const isInteractive = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";

const WIDGET_ACTION: Record<string, "on" | "off" | "key"> = {
  on: "on", enable: "on", off: "off", disable: "off", key: "key", regenerate: "key",
};

export interface FlexCommandDeps {
  facts: SessionFacts;
  activity: FlexActivity;
  presence: PresenceService;
  widget: WidgetService;
  panel: PanelController;
}

export function registerFlexSettings(pi: ExtensionAPI, deps: FlexCommandDeps): void {
  const { facts, activity, presence, widget, panel } = deps;

  const describeStatus = (stats: UsageStats): string => {
    const config = activity.config();
    const processes = presence.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    const local = chosen?.pid === process.pid;
    const state: PresenceState = local ? presence.publicState() : chosen?.presence ?? "off";
    const client = config.presence.clientId ? `app ${config.presence.clientId}` : "no app id";
    const windows = `${processes.length} pi ${processes.length === 1 ? "process" : "processes"}`;
    return `presence ${state} (${client}, every ${config.presence.updateIntervalSec}s) · source ${config.source} (${windows}) · usage ${compactTokens(stats.allTime.total)} tokens / ${formatCost(stats.allTime.cost)} · ${stats.sessions} sessions · scanned ${clockTime(new Date(stats.updatedAt))} · ${widget.statusText()}`;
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
      facts.setContext(ctx);
      activity.reloadConfig();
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
          await showUsage(ctx, await activity.store.get(), activity.config(), presence.publicState());
          return;
        case "usage":
        case "stats":
          await showUsage(ctx, await activity.store.get(), activity.config(), presence.publicState());
          return;
        case "on":
        case "off": {
          const enabled = sub.toLowerCase() === "on";
          const current = activity.config();
          await activity.applyConfig(sanitizeConfig({ ...current, presence: { ...current.presence, enabled } }, current));
          if (enabled && !isValidClientId(activity.config().presence.clientId)) {
            ctx.ui.notify("flex: set a Discord application id first", "warning");
            if (isInteractive(ctx)) await panel.open(ctx);
            return;
          }
          const state = presence.clientState() ?? (enabled ? "starting" : "off");
          ctx.ui.notify(`flex: presence ${state}`, "info");
          return;
        }
        case "reconnect":
          presence.stopPresence();
          await presence.syncPresence(true);
          ctx.ui.notify(`flex: presence ${presence.publicState()}`, "info");
          return;
        case "refresh":
          activity.store.invalidate();
          await presence.syncPresence(true);
          ctx.ui.notify(`flex: rescanning sessions · ${describeStatus(await activity.store.get())}`, "info");
          return;
        case "status":
          ctx.ui.notify(describeStatus(await activity.store.get()), "info");
          return;
        case "widget": {
          const action = arg ? WIDGET_ACTION[arg] : undefined;
          if (action === "on") {
            await widget.setEnabled(true);
            ctx.ui.notify(`flex: ${widget.statusText()} · tunnel port ${activity.config().widget.port} and paste the https URL into the widget site`, "info");
          } else if (action === "off") {
            await widget.setEnabled(false);
            ctx.ui.notify("flex: widget off", "info");
          } else if (action === "key") {
            await activity.applyConfig(withGeneratedWidgetKey(activity.config()));
            ctx.ui.notify(`flex: widget key rotated · ${widget.statusText()}`, "info");
          } else {
            ctx.ui.notify(`flex: ${widget.statusText()} · tunnel port ${activity.config().widget.port} (cloudflared/ngrok) and use the same path with ?key=`, "info");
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
