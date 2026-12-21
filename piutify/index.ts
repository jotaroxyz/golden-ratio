import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {createSessionRuntime, type SessionRuntime} from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import {SessionService} from "./session-service.ts";

export type { PiutifyConfig } from "./config.ts";
export { footerLine, footerShimmer } from "./session-service.ts";

export default function piutify(pi: ExtensionAPI): void {
  installPiutify(createSessionRuntime(pi));
}

export function installPiutify(runtime: SessionRuntime): void {
  const session = new SessionService(runtime.pi, runtime.facts);
  runtime.scope.onDispose(() => session.dispose());
}

export const subsystem: Subsystem = { id: "piutify", init: (runtime) => installPiutify(runtime) };
