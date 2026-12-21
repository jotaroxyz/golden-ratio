import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSessionRuntime, type SessionRuntime } from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import { ErrorReporter } from "../util.ts";
import { FlexCoordinator } from "./activity-service.ts";
import { registerFlexSettings } from "./commands.ts";

export default function flex(pi: ExtensionAPI): void {
	installFlex(createSessionRuntime(pi));
}

export function installFlex(runtime: SessionRuntime): void {
	const { pi, facts, scope } = runtime;
	const errors = new ErrorReporter((message) => {
		try {
			facts.context()?.ui.notify(`flex: ${message}`, "warning");
		} catch {}
	});
	const reportError = (error: unknown): void => {
		try {
			errors.report(error);
		} catch {}
	};

	scope.onDispose(facts.on("session_start", () => errors.reset()));
	const coordinator = new FlexCoordinator({ facts, reportError, clearError: () => errors.reset() });
	scope.onDispose(registerFlexSettings(pi, { coordinator }));
	scope.onDispose(() => coordinator.dispose());
}

export const subsystem: Subsystem = { id: "flex", init: (runtime) => installFlex(runtime) };
