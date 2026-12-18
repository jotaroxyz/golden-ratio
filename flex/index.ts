import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSessionFacts } from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import { FlexActivity } from "./activity-service.ts";
import { registerFlexSettings } from "./commands.ts";
import { isValidClientId } from "./config.ts";
import { PanelController } from "./panel-controller.ts";
import { PresenceService } from "./presence-service.ts";
import { WidgetService } from "./widget-service.ts";

export default function flex(pi: ExtensionAPI): void {
  const facts = getSessionFacts(pi);
  const reportError = (error: unknown): void => {
    facts.context()?.ui.notify(`flex: ${error instanceof Error ? error.message : String(error)}`, "warning");
  };

  const activity = new FlexActivity({
    facts,
    reportError,
    syncPresence: (push) => presence.syncPresence(push),
    syncWidget: (options) => widget.sync(options),
    publishSelfProcess: () => { presence.publishSelfProcess(); },
    getProcesses: () => presence.activeProcesses(),
    getSelf: () => presence.selfInfo(),
  });
  const presence: PresenceService = new PresenceService({
    facts,
    activity,
    reportError,
    syncWidget: (options) => widget.sync(options),
  });
  const widget: WidgetService = new WidgetService({ facts, activity, presence, reportError });
  const panel = new PanelController({ facts, activity, presence, widget, reportError });
  registerFlexSettings(pi, { facts, activity, presence, widget, panel });

  facts.on("session_start", () => {
    activity.clearTimers();
    presence.resetSession();
    widget.resetSession();
    activity.beginSession();
    if (!facts.snapshot().interactive) return;
    presence.publishSelfProcess();
    presence.startHeartbeat();
    activity.startTimers();
    void widget.sync().catch(reportError);
    const config = activity.config();
    if (!config.presence.enabled) return;
    if (!isValidClientId(config.presence.clientId)) return;
    void presence.syncPresence(true).catch(reportError);
  });

  facts.on("input", ({ source }) => {
    if (!facts.snapshot().interactive || source === "extension") return;
    presence.publishSelfProcess();
  });

  facts.on("before_agent_start", ({ messageType }) => {
    if (messageType !== "user" || !facts.snapshot().interactive) return;
    presence.publishSelfProcess();
    presence.scheduleUpdate(400);
  });

  facts.on("agent_settled", () => {
    if (!facts.snapshot().interactive) return;
    presence.publishSelfProcess();
    presence.scheduleUpdate(500);
  });

  const onMetaChange = (): void => {
    if (!facts.snapshot().interactive) return;
    presence.publishSelfProcess();
    presence.scheduleUpdate(300);
  };
  facts.on("model_select", onMetaChange);
  facts.on("thinking_level_select", onMetaChange);
  facts.on("session_info_changed", onMetaChange);

  facts.on("session_shutdown", () => {
    activity.stop();
    presence.shutdown();
    widget.shutdown();
    panel.close();
  });
}

export const subsystem: Subsystem = { id: "flex", dependencies: [], init: flex };
