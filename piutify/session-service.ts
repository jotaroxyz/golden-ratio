import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { installCollapsedToolImages } from "./tools.ts";
import { installThinkingPanels } from "./thinking.ts";
import { installUserPrompts } from "./user.ts";
import { installCompactDock } from "./dock.ts";
import { installConversationColumn } from "./conversation.ts";
import type { PiutifyConfigStore } from "./config.ts";
import { createFooter } from "./footer.ts";
import { EditorService } from "./editor-service.ts";
import type { SidebarProjects } from "./projects.ts";
import { wireSessionEvents } from "./session-events.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";
import { SessionTracker } from "./tracker.ts";
import type { SessionFacts } from "../session-facts.ts";

export interface SessionServiceDeps {
  pi: ExtensionAPI;
  facts: SessionFacts;
  config: PiutifyConfigStore;
  projects: SidebarProjects;
  terminal: TerminalService;
  sidebar: SidebarService;
}

/** Owns one TUI session's context, installers, footer, and cleanup. */
export class SessionService {
  private currentContext?: ExtensionContext;
  private renderTheme!: Theme;
  private reportedError = false;
  private readonly disposers: (() => void)[] = [];
  private readonly tracker: SessionTracker;
  private readonly editor: EditorService;
  private footer?: ReturnType<typeof createFooter>;
  private stopEvents: (() => void) | undefined;

  readonly reportError = (error: unknown): void => {
    if (!this.reportedError && this.currentContext) this.currentContext.ui.notify(`piutify: ${String(error)}`, "warning");
    this.reportedError = true;
  };

  constructor(private readonly deps: SessionServiceDeps) {
    this.tracker = new SessionTracker(deps.pi, this.reportError, deps.facts);
    this.editor = new EditorService(() => this.getRenderTheme());
    this.stopEvents = wireSessionEvents({
      facts: deps.facts,
      projects: deps.projects,
      sidebar: deps.sidebar,
      terminal: deps.terminal,
      start: (ctx) => this.start(ctx),
      cleanup: () => this.cleanup(),
      reportError: this.reportError,
    });
  }

  context(): ExtensionContext | undefined {
    return this.currentContext;
  }

  getRenderTheme(): Theme {
    if (this.currentContext) this.renderTheme = this.currentContext.ui.theme;
    return this.renderTheme;
  }

  async start(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      await this.deps.projects.enter(ctx).catch(this.reportError);
      return;
    }
    this.currentContext = ctx;
    this.renderTheme = ctx.ui.theme;
    try {
      await this.deps.config.load();
      await this.deps.projects.enter(ctx).catch(this.reportError);
      this.disposers.push(installCollapsedToolImages(() => this.deps.config.get().toolPreviews));
      this.disposers.push(installThinkingPanels(() => this.getRenderTheme()));
      this.disposers.push(installUserPrompts(() => this.getRenderTheme(), () => this.currentContext?.sessionManager.getBranch() ?? []));
      ctx.ui.setHeader((tui) => {
        this.deps.terminal.setTui(tui);
        return { render: () => [], invalidate() {} };
      });
      const sidebarComponent = this.deps.sidebar.createComponent();
      ctx.ui.setFooter((tui, theme, footerData) => {
        this.deps.terminal.setTui(tui);
        const footer = createFooter({
          ctx,
          tui,
          theme,
          footerData,
          facts: this.deps.facts,
          isCurrent: () => this.currentContext === ctx,
          sidebar: this.deps.sidebar,
          terminal: this.deps.terminal,
        });
        this.footer = footer;
        this.deps.sidebar.setRefresh(footer.refresh);
        return footer;
      });
      await this.deps.terminal.install(ctx.ui.theme);
      this.editor.apply(ctx, this.deps.config.get().minimalPrompt);
      const tui = this.deps.terminal.tui;
      if (tui) {
        this.disposers.push(installCompactDock(tui, {
          component: sidebarComponent,
          enabled: () => this.deps.sidebar.visible(),
        }));
        for (const component of tui.children.slice(0, 2)) {
          this.disposers.push(installConversationColumn(component, () => {
            const config = this.deps.config.get();
            return config.centerConversation ? config.conversationWidth : undefined;
          }));
        }
      }
      this.deps.sidebar.sync();
      ctx.ui.setWorkingVisible(false);
      ctx.ui.setHiddenThinkingLabel("Thought");
    } catch (error) {
      await this.cleanup();
      ctx.ui.notify(`piutify: ${String(error)}`, "error");
    }
  }

  applyEditor(): void {
    if (this.currentContext) this.editor.apply(this.currentContext, this.deps.config.get().minimalPrompt);
  }

  async cleanup(): Promise<void> {
    const stop = this.stopEvents;
    this.stopEvents = undefined;
    stop?.();
    this.tracker.dispose();
    this.deps.sidebar.cleanup();
    if (this.currentContext) this.renderTheme = this.currentContext.ui.theme;
    this.currentContext = undefined;
    this.footer?.dispose();
    this.footer = undefined;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.deps.terminal.cleanup();
    this.editor.reset();
    await this.deps.projects.close();
  }
}
