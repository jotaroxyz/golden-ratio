import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSessionRuntime, type SessionRuntime } from "../session-facts.ts";
import type { Subsystem } from "../subsystems.ts";
import { PiutifyActions } from "./actions.ts";
import { registerPiutifySettings } from "./commands.ts";
import { PiutifyConfigStore } from "./config.ts";
import { SidebarProjects } from "./projects.ts";
import { SessionService } from "./session-service.ts";
import { SidebarService } from "./sidebar-service.ts";
import { TerminalService } from "./terminal-service.ts";
import { registerToolReceipts } from "./tools.ts";

export type { PiutifyConfig } from "./config.ts";
export { piutifyConfigSchema } from "./config.ts";
export { footerLine, footerShimmer } from "./footer.ts";

export default function piutify(pi: ExtensionAPI): void {
  installPiutify(createSessionRuntime(pi));
}

export function installPiutify(runtime: SessionRuntime): void {
  const { pi, facts, scope } = runtime;
  const config = new PiutifyConfigStore();
  registerToolReceipts(pi, () => config.get().toolPreviews);

  const terminal = new TerminalService();
  const projects = new SidebarProjects();
  const actions = new PiutifyActions({ pi, projects, session: facts });
  const wiring: { session?: SessionService } = {};
  const sidebar = new SidebarService({
    projects,
    config: () => config.get(),
    active: () => wiring.session?.context() !== undefined,
    theme: () => wiring.session!.getRenderTheme(),
    getTui: () => terminal.tui,
    dispatch: (action) => { wiring.session?.dispatch(action); },
  });
  const session = new SessionService({ pi, facts, config, projects, terminal, sidebar, actions });
  wiring.session = session;
  registerPiutifySettings({ pi, config, sidebar, session, terminal });
  scope.onDispose(() => session.dispose());
}

export const subsystem: Subsystem = { id: "piutify", dependencies: [], init: (runtime) => installPiutify(runtime) };
