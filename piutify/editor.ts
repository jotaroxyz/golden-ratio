import { CustomEditor, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, truncateToWidth, type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

const fakeCursorStart = renderFakeCursor(" ").split(" ")[0]!;

const topBorder = "\x1b_piutify:top\x07";
const bottomBorder = "\x1b_piutify:bottom\x07";
const promptWidth = (width: number) => Math.min(2, Math.max(0, width - 2));

export function installThinCursor(tui: TUI): () => void {
  const previous = tui.getShowHardwareCursor();
  tui.setShowHardwareCursor(true);
  tui.terminal.write("\x1b[6 q");
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    tui.setShowHardwareCursor(previous);
    tui.terminal.write("\x1b[0 q");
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
    const lines = super.render(width - prefixWidth);
    const bottom = lines.indexOf(bottomBorder);
    this.contentRows = bottom - 1;
    const theme = this.getTheme();
    return [
      ...lines.slice(1, bottom).map((line) => {
        const active = line.includes(CURSOR_MARKER) || line.includes(fakeCursorStart);
        const prefix = prefixWidth ? theme.fg(active ? "success" : "dim", (active ? ">" : "|") + " ".repeat(prefixWidth - 1)) : "";
        return truncateToWidth(prefix + theme.fg("text", line), width, "");
      }),
      ...lines.slice(bottom + 1),
    ];
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const prefixWidth = promptWidth(event.width);
    return super.handleMouse({
      ...event,
      x: event.y < this.contentRows ? Math.max(0, event.x - prefixWidth) : event.x,
      y: event.y + (event.y < this.contentRows ? 1 : 2),
      width: Math.max(1, event.width - prefixWidth),
      height: event.height + 2,
    });
  }
}
