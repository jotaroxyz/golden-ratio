import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSessionRuntime, type SessionRuntime } from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import { ErrorReporter } from "../util.ts";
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
  const errors = new ErrorReporter((message) => {
    facts.context()?.ui.notify(`flex: ${message}`, "warning");
  });
  const reportError = (error: unknown): void => { errors.report(error); };
  scope.onDispose(facts.on("session_start", () => { errors.reset(); }));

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
    clearError: () => { errors.reset(); },
    onSessionEnd: () => { wiring.panel?.close(); },
  });
  wiring.coordinator = coordinator;
  const panel = new PanelController({ coordinator, reportError });
  wiring.panel = panel;
  registerFlexSettings(pi, { coordinator, panel });
  scope.onDispose(() => { coordinator.dispose(); });
}

export const subsystem: Subsystem = { id: "flex", init: (runtime) => installFlex(runtime) };
