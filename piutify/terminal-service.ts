import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { TerminalCanvas } from "./canvas.ts";
import { installThinCursor } from "./editor.ts";

/** Owns the active TUI handle, terminal colour canvas, and cursor restoration. */
export class TerminalService {
  private activeTui?: TUI;
  private canvasInstance?: TerminalCanvas;
  private restore?: () => void;

  get tui(): TUI | undefined {
    return this.activeTui;
  }

  get canvas(): TerminalCanvas | undefined {
    return this.canvasInstance;
  }

  get restoreTerminal(): (() => void) | undefined {
    return this.restore;
  }

  setTui(tui: TUI): void {
    this.activeTui = tui;
  }

  requestRender(): void {
    try { this.activeTui?.requestRender(); } catch { /* a torn-down renderer cannot take the host down. */ }
  }

  invalidate(): void {
    try { this.activeTui?.invalidate(); } catch { /* a torn-down renderer cannot take the host down. */ }
  }

  async install(theme: Theme): Promise<void> {
    const colors = this.activeTui ? await this.activeTui.queryTerminalColors({ timeoutMs: 100 }) : {};
    if (this.activeTui) {
      this.canvasInstance = new TerminalCanvas(this.activeTui.terminal, colors);
      const restoreCursor = installThinCursor(this.activeTui);
      const terminalCanvas = this.canvasInstance;
      this.restore = () => { restoreCursor(); terminalCanvas.restore(); };
      process.once("exit", this.restore);
    }
    this.canvasInstance?.apply(theme);
  }

  cleanup(): void {
    try { this.activeTui?.invalidate(); } catch { /* teardown must still restore the terminal. */ }
    const restore = this.restore;
    this.restore = undefined;
    if (restore) {
      process.off("exit", restore);
      try { restore(); } catch { /* terminal restoration is best effort during teardown. */ }
    }
    this.canvasInstance = undefined;
    this.activeTui = undefined;
  }
}
