import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, type TUI } from "@earendil-works/pi-tui";
import type { SessionFacts } from "../session-facts.ts";
import type { PiutifyConfig } from "./config.ts";
import { sidebarWidth } from "./dock.ts";
import { EDITOR_CHILD } from "./native.ts";
import type { SidebarProject } from "./projects.ts";
import type { SidebarProjects } from "./projects.ts";
import { PiutifySidebar, type SidebarAction } from "./sidebar.ts";

export interface SidebarServiceDeps {
  facts: SessionFacts;
  projects: SidebarProjects;
  config: () => PiutifyConfig;
  getContext: () => ExtensionContext | undefined;
  getRenderTheme: () => Theme;
  getTui: () => TUI | undefined;
  reportError: (error: unknown) => void;
  act: (action: SidebarAction, ctx: ExtensionContext) => Promise<void>;
}

/** Owns the sidebar component, project polling, and its visibility timer. */
export class SidebarService {
  private sidebar?: PiutifySidebar;
  private timer?: NodeJS.Timeout;
  private refresh?: () => void;
  private projectRows: SidebarProject[] = [];
  private projectSignature = "";
  private polling = false;

  constructor(private readonly deps: SidebarServiceDeps) {}

  get rows(): SidebarProject[] {
    return this.projectRows;
  }

  get signature(): string {
    return this.projectSignature;
  }

  component(): PiutifySidebar | undefined {
    return this.sidebar;
  }

  setRefresh(refresh: (() => void) | undefined): void {
    this.refresh = refresh;
  }

  refreshView(): void {
    this.refresh?.();
  }

  visible(): boolean {
    const ctx = this.deps.getContext();
    return !!ctx && this.deps.config().sidebar && sidebarWidth(this.deps.getTui()?.terminal.columns ?? 0) > 0;
  }

  tooNarrow(): boolean {
    return sidebarWidth(this.deps.getTui()?.terminal.columns ?? 0) === 0;
  }

  createComponent(): PiutifySidebar {
    const component = new PiutifySidebar(
      this.deps.getRenderTheme,
      () => this.deps.getTui()?.terminal.rows ?? 1,
      () => { this.deps.getTui()?.requestRender(); },
      (action) => {
        const ctx = this.deps.getContext();
        if (ctx && this.visible() && !this.deps.getTui()?.hasOverlay()) {
          void this.deps.act(action, ctx).catch(this.deps.reportError);
        }
      },
      () => { this.unfocus(); },
    );
    this.sidebar = component;
    return component;
  }

  unfocus(): void {
    const sidebar = this.sidebar;
    const tui = this.deps.getTui();
    if (!sidebar?.focused || !tui) return;
    const editor = tui.children[EDITOR_CHILD];
    if (editor instanceof Container) tui.setFocus(editor.children[0] ?? null);
  }

  update(data: Parameters<PiutifySidebar["update"]>[0]): void {
    this.sidebar?.update(data);
  }

  animate(): void {
    this.sidebar?.animate();
  }

  async pollProjects(): Promise<void> {
    if (!this.visible() || this.polling) return;
    this.polling = true;
    try {
      const rows = await this.deps.projects.read();
      if (!this.visible()) return;
      const signature = JSON.stringify(rows);
      if (signature !== this.projectSignature) {
        this.projectSignature = signature;
        this.projectRows = rows;
        this.refreshView();
        this.deps.getTui()?.requestRender();
      }
    } finally { this.polling = false; }
  }

  sync(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (!this.deps.config().sidebar || !this.deps.getContext()) {
      this.unfocus();
    } else {
      this.refreshView();
      void this.pollProjects().catch(this.deps.reportError);
      let ticks = 0;
      this.timer = setInterval(() => {
        if (!this.visible()) return;
        if (this.deps.facts.snapshot().working) {
          this.refreshView();
          this.deps.getTui()?.requestRender();
        }
        if (++ticks % 2 === 0) void this.pollProjects().catch(this.deps.reportError);
      }, 1000);
      this.timer.unref();
    }
    this.deps.getTui()?.invalidate();
    this.deps.getTui()?.requestRender();
  }

  cleanup(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unfocus();
    this.sidebar?.update(undefined);
    this.refresh = undefined;
  }
}
