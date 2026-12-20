import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, type TUI } from "@earendil-works/pi-tui";
import type { PiutifyConfig } from "./config.ts";
import { sidebarWidth } from "./dock.ts";
import { EDITOR_CHILD } from "./native.ts";
import type { SidebarProject, SidebarProjects } from "./projects.ts";
import { PiutifySidebar, type SidebarAction, type SidebarData } from "./sidebar.ts";

export interface SidebarServiceDeps {
  projects: SidebarProjects;
  config: () => PiutifyConfig;
  /** True while a session controller has an active session context. */
  active: () => boolean;
  theme: () => Theme;
  getTui: () => TUI | undefined;
  dispatch: (action: SidebarAction) => void;
}

/** Owns the sidebar component, project polling, and its visibility/focus state. */
export class SidebarService {
  private sidebar?: PiutifySidebar;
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

  visible(): boolean {
    return this.deps.active() && this.deps.config().sidebar && sidebarWidth(this.deps.getTui()?.terminal.columns ?? 0) > 0;
  }

  tooNarrow(): boolean {
    return sidebarWidth(this.deps.getTui()?.terminal.columns ?? 0) === 0;
  }

  createComponent(): PiutifySidebar {
    const component = new PiutifySidebar(
      this.deps.theme,
      () => this.deps.getTui()?.terminal.rows ?? 1,
      () => { this.deps.getTui()?.requestRender(); },
      (action) => {
        const tui = this.deps.getTui();
        if (this.deps.active() && this.visible() && !tui?.hasOverlay()) this.deps.dispatch(action);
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

  update(data: SidebarData | undefined): void {
    this.sidebar?.update(data);
  }

  animate(): void {
    this.sidebar?.animate();
  }

  /** Compatibility shim for legacy session-event wiring; the session controller owns refreshes. */
  refreshView(): void {
    this.sidebar?.invalidate();
  }

  /** Returns true when the polled project rows changed and the view should be refreshed. */
  async pollProjects(): Promise<boolean> {
    if (!this.visible() || this.polling) return false;
    this.polling = true;
    try {
      const rows = await this.deps.projects.read();
      if (!this.visible()) return false;
      const signature = JSON.stringify(rows);
      if (signature === this.projectSignature) return false;
      this.projectSignature = signature;
      this.projectRows = rows;
      return true;
    } finally { this.polling = false; }
  }

  cleanup(): void {
    this.polling = false;
    this.unfocus();
    this.sidebar?.update(undefined);
    this.sidebar = undefined;
  }
}
