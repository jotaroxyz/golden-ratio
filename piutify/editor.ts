import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, truncateToWidth, type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

const fakeCursorStart = renderFakeCursor(" ").split(" ")[0]!;

const topBorder = "\x1b_piutify:top\x07";
const bottomBorder = "\x1b_piutify:bottom\x07";
const promptWidth = (width: number) => Math.min(2, Math.max(0, width - 2));

export function installThinCursor(tui: TUI): () => void {
  const previous = tui.getShowHardwareCursor();
  try { tui.setShowHardwareCursor(true); } catch { /* keep the native cursor if the host rejects cursor updates. */ }
  try { tui.terminal.write("\x1b[6 q"); } catch { /* an unavailable terminal cannot crash startup. */ }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try { tui.setShowHardwareCursor(previous); } catch { /* restore is best effort. */ }
    try { tui.terminal.write("\x1b[0 q"); } catch { /* the terminal may already be closed. */ }
  };
}

export class PiutifyEditor extends CustomEditor {
  private contentRows = 1;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, private readonly getTheme: () => Theme) {
    super(tui, theme, keybindings, { paddingX: 0 });
  }

  override setPaddingX(_padding: number): void {
    super.setPaddingX(0);
  }

  protected override renderTopBorder(): string { return topBorder; }
  protected override renderBottomBorder(): string { return bottomBorder; }

  override render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (!width) return [];
    const prefixWidth = promptWidth(width);
    let lines: string[];
    try { lines = super.render(width - prefixWidth); } catch { return []; }
    const bottom = lines.indexOf(bottomBorder);
    if (bottom > 0) this.contentRows = bottom - 1;
    try {
      const theme = this.getTheme();
      const content = bottom > 0 ? lines.slice(1, bottom) : lines;
      const tail = bottom > 0 ? lines.slice(bottom + 1) : [];
      return [
        ...content.map((line) => {
          const active = line.includes(CURSOR_MARKER) || line.includes(fakeCursorStart);
          const prefix = prefixWidth ? theme.fg(active ? "success" : "dim", (active ? ">" : "|") + " ".repeat(prefixWidth - 1)) : "";
          return truncateToWidth(prefix + theme.fg("text", line), width, "");
        }),
        ...tail,
      ];
    } catch {
      return bottom > 0 ? lines.slice(1, bottom) : lines;
    }
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    try {
      const eventWidth = Number.isFinite(event.width) ? Math.max(1, Math.floor(event.width)) : 0;
      const prefixWidth = promptWidth(eventWidth);
      const row = event.y < this.contentRows ? 1 : 2;
      return super.handleMouse({
        ...event,
        x: event.y < this.contentRows ? Math.max(0, event.x - prefixWidth) : event.x,
        y: event.y + row,
        width: Math.max(1, eventWidth - prefixWidth),
        height: Number.isFinite(event.height) ? Math.max(0, Math.floor(event.height)) + 2 : event.height,
      });
    } catch { return undefined; }
  }
}
