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
    this.activeTui?.requestRender();
  }

  invalidate(): void {
    this.activeTui?.invalidate();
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
    this.activeTui?.invalidate();
    if (this.restore) {
      this.restore();
      process.off("exit", this.restore);
      this.restore = undefined;
    }
    this.canvasInstance = undefined;
    this.activeTui = undefined;
  }
}
