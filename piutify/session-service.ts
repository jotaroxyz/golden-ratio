import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { SessionFactEvents, SessionFacts } from "../session-facts.ts";
import type { PiutifyActions, ActionOptions } from "./actions.ts";
import { installCollapsedToolImages } from "./tools.ts";
import { installThinkingPanels } from "./thinking.ts";
import { installUserPrompts } from "./user.ts";
import { dockSlots } from "../host.ts";
import { installCompactDock } from "./dock.ts";
import { installConversationColumn } from "./conversation.ts";
import type { PiutifyConfigStore } from "./config.ts";
import { contextLabel, sidebarContext } from "./context.ts";
import { createFooter, type FooterView, type FooterData } from "./footer.ts";
import { EditorService } from "./editor-service.ts";
import type { SidebarProjects, SidebarSession } from "./projects.ts";
import { directoryLabel, sidebarCost, type SidebarAction, type SidebarData } from "./sidebar.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";
import { SessionTracker } from "./tracker.ts";

export interface SessionServiceDeps {
  pi: ExtensionAPI;
  facts: SessionFacts;
  config: PiutifyConfigStore;
  projects: SidebarProjects;
  terminal: TerminalService;
  sidebar: SidebarService;
  actions: PiutifyActions;
}

/** The single Piutify session controller: owns session state changes, view data, timing, and interaction dispatch. */
export class SessionService {
  private currentContext?: ExtensionContext;
  private renderTheme!: Theme;
  private reportedError = "";
  private readonly disposers: (() => void)[] = [];
  private tracker?: SessionTracker;
  private readonly editor: EditorService;
  private footer?: ReturnType<typeof createFooter>;
  private footerData?: FooterData;
  private cadenceTimer?: NodeJS.Timeout;
  private cadenceTicks = 0;
  private animationTimer?: NodeJS.Timeout;
  private configRefreshAt = 0;
  private usageKey?: string;
  private usageLabel = "";
  private sidebarUsageKey?: string;
  private sidebarUsage = "";
  private sidebarSignature = "";
  private readonly offs: (() => void)[] = [];

  readonly reportError = (error: unknown): void => {
    let message: string;
    try { message = String(error); } catch { message = "unknown error"; }
    if (!this.currentContext || message === this.reportedError) return;
    this.reportedError = message;
    try { this.currentContext.ui.notify(`piutify: ${message}`, "warning"); } catch { /* a stale host context cannot be reported to. */ }
  };

  constructor(private readonly deps: SessionServiceDeps) {
    this.editor = new EditorService(() => this.getRenderTheme());
    const { facts } = deps;
    const refresh = (): void => {
      try {
        this.refreshSidebarView();
        deps.terminal.requestRender();
      } catch (error) { this.reportError(error); }
    };
    this.offs.push(
      facts.on("session_start", ({ ctx }) => this.start(ctx).catch(this.reportError)),
      facts.on("agent_start", ({ ctx }) => {
        try {
          if (!facts.snapshot().tracking) return;
          void deps.projects.update("running", ctx).catch(this.reportError);
          refresh();
        } catch (error) { this.reportError(error); }
      }),
      facts.on("turn_start", () => {
        if (!facts.snapshot().tracking) return;
        refresh();
      }),
      facts.on("turn_end", () => { refresh(); }),
      facts.on("model_select", () => { refresh(); }),
      facts.on("thinking_level_select", () => { refresh(); }),
      facts.on("session_info_changed", ({ ctx }) => {
        try {
          if (!facts.snapshot().tracking || !ctx) return;
          void deps.projects.enter(ctx).catch(this.reportError);
        } catch (error) { this.reportError(error); }
      }),
      facts.on("agent_settled", async ({ outcome, ctx }: SessionFactEvents["agent_settled"]) => {
        try {
          if (!facts.snapshot().tracking) return;
          await deps.projects.update(outcome, ctx).catch(this.reportError);
          refresh();
          await this.pollProjects().catch(this.reportError);
          deps.terminal.requestRender();
        } catch (error) { this.reportError(error); }
      }),
      facts.on("session_shutdown", () => this.cleanup()),
    );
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
      this.deps.projects.reopen();
      await this.deps.projects.enter(ctx).catch(this.reportError);
      return;
    }
    if (this.currentContext || this.tracker || this.footer || this.disposers.length) await this.cleanup();
    this.reportedError = "";
    this.currentContext = ctx;
    this.renderTheme = ctx.ui.theme;
    this.resetViewCaches();
    try {
      await this.deps.config.load();
      this.deps.projects.reopen();
      await this.deps.projects.enter(ctx).catch(this.reportError);
      this.tracker = new SessionTracker(this.deps.pi, this.reportError, this.deps.facts);
      this.disposers.push(installCollapsedToolImages(() => this.deps.config.cached().toolPreviews));
      this.disposers.push(installThinkingPanels(() => this.getRenderTheme()));
      this.disposers.push(installUserPrompts(() => this.getRenderTheme(), () => this.currentContext?.sessionManager.getBranch() ?? []));
      ctx.ui.setHeader((tui) => {
        this.deps.terminal.setTui(tui);
        return { render: () => [], invalidate() {} };
      });
      const sidebarComponent = this.deps.sidebar.createComponent();
      ctx.ui.setFooter((tui, theme, footerData) => {
        this.deps.terminal.setTui(tui);
        this.footerData = footerData;
        const footer = createFooter({
          tui,
          theme,
          footerData,
          terminal: this.deps.terminal,
          view: () => this.footerView(),
        });
        this.footer = footer;
        return footer;
      });
      await this.deps.terminal.install(ctx.ui.theme);
      this.editor.apply(ctx, this.deps.config.cached().minimalPrompt);
      const tui = this.deps.terminal.tui;
      if (tui) {
        // Resolve slots before the compact dock replaces the fullscreen root with the sidebar wrapper.
        const slots = dockSlots(tui);
        if (!slots?.document || !slots.pending) throw new Error("piutify: unsupported native conversation layout");
        this.disposers.push(installCompactDock(tui, {
          component: sidebarComponent,
          enabled: () => this.deps.sidebar.visible(),
        }));
        for (const component of [slots.document, slots.pending]) {
          this.disposers.push(installConversationColumn(component, () => {
            const config = this.deps.config.cached();
            return config.centerConversation ? config.conversationWidth : undefined;
          }));
        }
      }
      this.syncSidebar();
      this.startAnimation();
      ctx.ui.setWorkingVisible(false);
      ctx.ui.setHiddenThinkingLabel("Thought");
    } catch (error) {
      await this.cleanup();
      try { ctx.ui.notify(`piutify: ${String(error)}`, "error"); } catch { /* the host context may already be gone. */ }
    }
  }

  applyEditor(): void {
    if (this.currentContext) this.editor.apply(this.currentContext, this.deps.config.get().minimalPrompt);
  }

  /** Start or stop the sidebar refresh cadence using the current configuration. */
  syncSidebar(): void {
    clearInterval(this.cadenceTimer);
    this.cadenceTimer = undefined;
    this.cadenceTicks = 0;
    if (!this.deps.config.get().sidebar || !this.currentContext) {
      this.deps.sidebar.unfocus();
    } else {
      try {
        this.refreshSidebarView();
      } catch (error) { this.reportError(error); }
      void this.pollProjects().catch(this.reportError);
      this.cadenceTimer = setInterval(() => {
        try {
          if (!this.deps.sidebar.visible()) return;
          if (this.deps.facts.snapshot().working) {
            this.refreshSidebarView();
            this.deps.terminal.requestRender();
          }
          if (++this.cadenceTicks % 2 === 0) void this.pollProjects().catch(this.reportError);
        } catch (error) { this.reportError(error); }
      }, 1000);
      this.cadenceTimer.unref();
    }
    this.deps.terminal.invalidate();
    this.deps.terminal.requestRender();
  }

  dispatch(action: SidebarAction): void {
    const ctx = this.currentContext;
    if (!ctx) return;
    void this.performAction(action, ctx).catch(this.reportError);
  }

  async performAction(action: SidebarAction, ctx: ExtensionContext): Promise<void> {
    await this.deps.actions.perform(action, ctx, this.actionOptions());
  }

  async showProjects(ctx: ExtensionContext): Promise<void> {
    await this.deps.actions.showProjects(ctx, this.actionOptions());
  }

  async cleanup(): Promise<void> {
    clearInterval(this.cadenceTimer);
    clearInterval(this.animationTimer);
    this.cadenceTimer = undefined;
    this.animationTimer = undefined;
    this.cadenceTicks = 0;
    try { this.tracker?.dispose(); } catch { /* teardown must still release every other resource. */ }
    this.tracker = undefined;
    try { this.deps.sidebar.cleanup(); } catch { /* teardown must still release every other resource. */ }
    try {
      if (this.currentContext) this.renderTheme = this.currentContext.ui.theme;
    } catch { /* retain the last usable render theme. */ }
    this.currentContext = undefined;
    try { this.footer?.dispose(); } catch { /* teardown must still release every other resource. */ }
    this.footer = undefined;
    this.footerData = undefined;
    const disposers = this.disposers.splice(0);
    for (const dispose of disposers) {
      try { dispose(); } catch { /* keep restoring the remaining seams. */ }
    }
    try { this.deps.terminal.cleanup(); } catch { /* teardown must still release every other resource. */ }
    this.editor.reset();
    this.resetViewCaches();
    try { await this.deps.projects.close(); } catch (error) { this.reportError(error); }
  }

  async dispose(): Promise<void> {
    for (const off of this.offs.splice(0).reverse()) off();
    await this.cleanup();
  }

  private actionOptions(): ActionOptions {
    return {
      onViewed: (session: SidebarSession) => {
        void this.markViewed(session).catch(this.reportError);
      },
    };
  }

  private async markViewed(session: SidebarSession): Promise<void> {
    await this.deps.projects.viewed(session);
    await this.pollProjects();
  }

  private async pollProjects(): Promise<void> {
    const changed = await this.deps.sidebar.pollProjects();
    if (!changed) return;
    this.refreshSidebarView();
    this.deps.terminal.requestRender();
  }

  private resetViewCaches(): void {
    this.usageKey = undefined;
    this.usageLabel = "";
    this.sidebarUsageKey = undefined;
    this.sidebarUsage = "";
    this.sidebarSignature = "";
  }

  private statusText(): string {
    const statuses = this.footerData?.getExtensionStatuses();
    return statuses ? [...statuses.values()].filter(Boolean).join(" · ") : "";
  }

  private refreshSidebarView(): void {
    const ctx = this.currentContext;
    if (!ctx || !this.deps.sidebar.visible()) return;
    const snapshot = this.deps.facts.snapshot();
    const model = snapshot.model;
    const key = `${ctx.sessionManager.getLeafId()}:${model?.provider}/${model?.id}`;
    if (key !== this.sidebarUsageKey) {
      this.sidebarUsageKey = key;
      this.sidebarUsage = sidebarContext(ctx, sidebarCost(ctx.sessionManager.getEntries()));
    }
    const data: SidebarData = {
      cwd: ctx.cwd,
      elapsed: snapshot.elapsedMs,
      working: snapshot.working,
      turns: snapshot.turns,
      model: model?.name ?? model?.id ?? "no model",
      thinking: snapshot.thinking,
      context: this.sidebarUsage,
      statuses: this.statusText(),
      projects: this.deps.sidebar.rows,
    };
    const signature = JSON.stringify([
      data.working, Math.floor(data.elapsed / 1000), data.turns, data.model, data.thinking,
      data.context, data.statuses, this.deps.sidebar.signature,
    ]);
    if (signature === this.sidebarSignature) return;
    this.sidebarSignature = signature;
    this.deps.sidebar.update(data);
  }

  private footerView(): FooterView {
    const ctx = this.currentContext;
    if (!ctx) return { active: false, sidebarVisible: false, idle: true, left: "", right: "" };
    if (this.deps.sidebar.visible()) return { active: true, sidebarVisible: true, idle: ctx.isIdle(), left: "", right: "" };
    this.deps.sidebar.unfocus();
    const statuses = this.statusText();
    const snapshot = this.deps.facts.snapshot();
    const model = snapshot.model;
    const key = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId()}:${model?.provider}/${model?.id}`;
    if (key !== this.usageKey) {
      this.usageKey = key;
      this.usageLabel = contextLabel(ctx);
    }
    const modelLabel = model?.name ?? model?.id ?? "no model";
    const level = snapshot.thinking;
    const directory = directoryLabel(ctx.cwd);
    const left = [directory, this.footerData?.getGitBranch(), statuses].filter(Boolean).join(" · ");
    const right = [modelLabel, level === "off" ? "" : level, this.usageLabel].filter(Boolean).join(" · ");
    return { active: true, sidebarVisible: false, idle: ctx.isIdle(), left, right };
  }

  private startAnimation(): void {
    clearInterval(this.animationTimer);
    this.configRefreshAt = 0;
    this.animationTimer = setInterval(() => {
      try {
        const now = Date.now();
        if (now - this.configRefreshAt >= 1000) {
          this.configRefreshAt = now;
          this.deps.config.get();
        }
        const ctx = this.currentContext;
        if (!ctx || ctx.isIdle()) return;
        if (this.deps.sidebar.visible()) {
          this.deps.sidebar.animate();
          return;
        }
        this.footer?.tick();
      } catch (error) { this.reportError(error); }
    }, 80);
    this.animationTimer.unref();
  }
}
