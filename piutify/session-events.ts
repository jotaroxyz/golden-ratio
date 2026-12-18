import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionFactEvents, SessionFacts } from "../session-facts.ts";
import type { SidebarProjects } from "./projects.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";

export interface SessionEventDeps {
  facts: SessionFacts;
  projects: SidebarProjects;
  sidebar: SidebarService;
  terminal: TerminalService;
  start: (ctx: ExtensionContext) => Promise<void>;
  cleanup: () => Promise<void>;
  reportError: (error: unknown) => void;
}

/** Wires session lifecycle events to the sidebar/terminal services and returns the cleanup hook. */
export function wireSessionEvents(deps: SessionEventDeps): () => void {
  const { facts, projects, sidebar, terminal, reportError } = deps;
  const refresh = () => {
    sidebar.refreshView();
    terminal.requestRender();
  };
  const whenTracking = <T>(handler: (event: T) => void | Promise<void>) => (event: T) => {
    if (!facts.snapshot().tracking) return;
    return handler(event);
  };
  const offs = [
    facts.on("session_start", ({ ctx }) => deps.start(ctx)),
    facts.on("agent_start", whenTracking<SessionFactEvents["agent_start"]>(({ ctx }) => {
      void projects.update("running", ctx).catch(reportError);
      refresh();
    })),
    facts.on("turn_start", whenTracking<SessionFactEvents["turn_start"]>(() => {
      refresh();
    })),
    facts.on("turn_end", () => {
      refresh();
    }),
    facts.on("model_select", () => {
      refresh();
    }),
    facts.on("thinking_level_select", () => {
      refresh();
    }),
    facts.on("session_info_changed", whenTracking<SessionFactEvents["session_info_changed"]>(({ ctx }) => {
      if (ctx) void projects.enter(ctx).catch(reportError);
    })),
    facts.on("agent_settled", whenTracking<SessionFactEvents["agent_settled"]>(async ({ outcome, ctx }) => {
      await projects.update(outcome, ctx).catch(reportError);
      refresh();
      await sidebar.pollProjects().catch(reportError);
      terminal.requestRender();
    })),
    facts.on("session_shutdown", () => deps.cleanup()),
  ];
  return () => {
    for (const off of offs.splice(0)) off();
  };
}
