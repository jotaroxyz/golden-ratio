import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionFacts } from "../session-facts.ts";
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
  const offs = [
    facts.on("session_start", ({ ctx }) => deps.start(ctx)),
    facts.on("agent_start", ({ ctx }) => {
      if (!facts.snapshot().tracking) return;
      void projects.update("running", ctx).catch(reportError);
      sidebar.refreshView();
      terminal.requestRender();
    }),
    facts.on("turn_start", () => {
      if (!facts.snapshot().tracking) return;
      sidebar.refreshView();
      terminal.requestRender();
    }),
    facts.on("turn_end", () => {
      sidebar.refreshView();
      terminal.requestRender();
    }),
    facts.on("model_select", () => {
      sidebar.refreshView();
      terminal.requestRender();
    }),
    facts.on("thinking_level_select", () => {
      sidebar.refreshView();
      terminal.requestRender();
    }),
    facts.on("session_info_changed", ({ ctx }) => {
      if (facts.snapshot().tracking && ctx) void projects.enter(ctx).catch(reportError);
    }),
    facts.on("agent_settled", async ({ outcome, ctx }) => {
      if (!facts.snapshot().tracking) return;
      await projects.update(outcome, ctx).catch(reportError);
      sidebar.refreshView();
      await sidebar.pollProjects().catch(reportError);
      terminal.requestRender();
    }),
    facts.on("session_shutdown", () => deps.cleanup()),
  ];
  return () => {
    for (const off of offs.splice(0)) off();
  };
}
