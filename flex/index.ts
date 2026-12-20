import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSessionRuntime, type SessionRuntime } from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import { FlexCoordinator } from "./activity-service.ts";
import { registerFlexSettings } from "./commands.ts";
import { PanelController } from "./panel-controller.ts";
import { PresenceService } from "./presence-service.ts";
import { WidgetService } from "./widget-service.ts";

export default function flex(pi: ExtensionAPI): void {
  installFlex(createSessionRuntime(pi));
}

export function installFlex(runtime: SessionRuntime): void {
  const { pi, facts, scope } = runtime;
  const reportError = (error: unknown): void => {
    facts.context()?.ui.notify(`flex: ${error instanceof Error ? error.message : String(error)}`, "warning");
  };

  const wiring: { coordinator?: FlexCoordinator; panel?: PanelController } = {};
  const presence = new PresenceService({
    reportError,
    notify: (message) => { facts.context()?.ui.notify(message, "warning"); },
    onStateChange: (state, error) => { wiring.coordinator?.presenceChanged(state, error); },
  });
  const widget = new WidgetService({ reportError });
  const coordinator = new FlexCoordinator({
    facts,
    presence,
    widget,
    reportError,
    onSessionEnd: () => { wiring.panel?.close(); },
  });
  wiring.coordinator = coordinator;
  const panel = new PanelController({ coordinator, reportError });
  wiring.panel = panel;
  registerFlexSettings(pi, { coordinator, panel });
  scope.onDispose(() => { coordinator.dispose(); });
}

export const subsystem: Subsystem = { id: "flex", dependencies: [], init: (runtime) => installFlex(runtime) };
