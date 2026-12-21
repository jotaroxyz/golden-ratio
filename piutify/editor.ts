import {CustomEditor, type KeybindingsManager, type Theme} from "@earendil-works/pi-coding-agent";
import {CURSOR_MARKER, renderFakeCursor, truncateToWidth, type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult} from "@earendil-works/pi-tui";
import {attempt, columns, rescue} from "./support.ts";

const fakeCursorStart = renderFakeCursor(" ").split(" ")[0]!;
const topBorder = "\x1b_piutify:top\x07";
const bottomBorder = "\x1b_piutify:bottom\x07";
const promptWidth = (width: number) => Math.min(2, Math.max(0, width - 2));

export function installThinCursor(tui: TUI): () => void {
  const previous = tui.getShowHardwareCursor();
  attempt(() => tui.setShowHardwareCursor(true), undefined); // keep the native cursor if the host rejects cursor updates.
  attempt(() => tui.terminal.write("\x1b[6 q"), undefined); // an unavailable terminal cannot crash startup.
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    attempt(() => tui.setShowHardwareCursor(previous), undefined); // restore is best effort.
    attempt(() => tui.terminal.write("\x1b[0 q"), undefined); // the terminal may already be closed.
  };
}

export class PiutifyEditor extends CustomEditor {
  private contentRows = 1;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, private readonly getTheme: () => Theme) {
    super(tui, theme, keybindings, { paddingX: 0 });
  }

  override setPaddingX(_padding: number): void { super.setPaddingX(0); }
  protected override renderTopBorder(): string { return topBorder; }
  protected override renderBottomBorder(): string { return bottomBorder; }

  override render(width: number): string[] {
    width = columns(width);
    if (!width) return [];
    const prefixWidth = promptWidth(width);
    const lines = attempt(() => super.render(width - prefixWidth), []);
    const bottom = lines.indexOf(bottomBorder);
    if (bottom > 0) this.contentRows = bottom - 1;
    const content = bottom > 0 ? lines.slice(1, bottom) : lines;
    return attempt(() => {
      const theme = this.getTheme();
      return [...content.map((line) => {
        const active = line.includes(CURSOR_MARKER) || line.includes(fakeCursorStart);
        const marker = prefixWidth ? theme.fg(active ? "success" : "dim", (active ? ">" : "|") + " ".repeat(prefixWidth - 1)) : "";
        return truncateToWidth(marker + theme.fg("text", line), width, "");
      }), ...(bottom > 0 ? lines.slice(bottom + 1) : [])];
    }, content);
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return rescue(() => {
      const eventWidth = Math.max(1, columns(event.width));
      const prefixWidth = promptWidth(eventWidth);
      const row = event.y < this.contentRows ? 1 : 2;
      return super.handleMouse({
        ...event,
        x: event.y < this.contentRows ? Math.max(0, event.x - prefixWidth) : event.x,
        y: event.y + row,
        width: Math.max(1, eventWidth - prefixWidth),
        height: Number.isFinite(event.height) ? Math.max(0, Math.floor(event.height)) + 2 : event.height,
      });
    }, () => undefined);
  }
}
