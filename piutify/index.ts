import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSessionFacts } from "../session-facts.ts";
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

const toolReceiptGetters = new WeakMap<ExtensionAPI, () => boolean>();
const toolReceiptsInstalled = new WeakSet<ExtensionAPI>();

export default function piutify(pi: ExtensionAPI): void {
  const config = new PiutifyConfigStore();
  if (!toolReceiptsInstalled.has(pi)) {
    toolReceiptsInstalled.add(pi);
    registerToolReceipts(pi, () => toolReceiptGetters.get(pi)?.() ?? true);
  }
  toolReceiptGetters.set(pi, () => config.get().toolPreviews);

  const facts = getSessionFacts(pi);
  const terminal = new TerminalService();
  const projects = new SidebarProjects();
  const actions: PiutifyActions = new PiutifyActions({
    pi,
    projects,
    getContext: () => session.context(),
    getSidebar: () => sidebar,
    reportError: (error) => { session.reportError(error); },
  });
  const sidebar: SidebarService = new SidebarService({
    facts,
    projects,
    config: () => config.get(),
    getContext: () => session.context(),
    getRenderTheme: () => session.getRenderTheme(),
    getTui: () => terminal.tui,
    reportError: (error) => { session.reportError(error); },
    act: (action, ctx) => actions.perform(action, ctx),
  });
  const session: SessionService = new SessionService({ pi, facts, config, projects, terminal, sidebar });
  registerPiutifySettings({ pi, config, sidebar, actions, session, terminal });
}

export const subsystem: Subsystem = { id: "piutify", dependencies: [], init: piutify };
