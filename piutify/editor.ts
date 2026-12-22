import {CustomEditor, type KeybindingsManager, type Theme} from "@earendil-works/pi-coding-agent";
import {CURSOR_MARKER, renderFakeCursor, truncateToWidth, type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult} from "@earendil-works/pi-tui";
import {attempt, columns, rescue, themeKey} from "./support.ts";

const fakeCursorStart = renderFakeCursor(" ").split(" ")[0]!;
const topBorder = "\x1b_piutify:top\x07";
const bottomBorder = "\x1b_piutify:bottom\x07";
const promptWidth = (width: number) => Math.min(2, Math.max(0, width - 2));

interface EditorRenderCache {
  width: number;
  rows: number | undefined;
  focused: boolean;
  theme: unknown;
  editorTheme: unknown;
  paddingX: unknown;
  scrollOffset: unknown;
  autocompleteState: unknown;
  autocompleteList: unknown;
  text: string;
  cursorLine: number;
  cursorCol: number;
  lines: string[];
}

interface CursorOwner {
  refs: number;
  previous: boolean;
  written: boolean;
}

const cursorOwners = new WeakMap<object, CursorOwner>();

export function installThinCursor(tui: TUI): () => void {
  let owner = cursorOwners.get(tui);
  if (!owner) {
    owner = { refs: 0, previous: attempt(() => tui.getShowHardwareCursor(), false), written: false };
    cursorOwners.set(tui, owner);
  }
  owner.refs++;
  if (owner.refs === 1) {
    attempt(() => tui.setShowHardwareCursor(true), undefined); // keep the native cursor if the host rejects cursor updates.
    attempt(() => tui.terminal.write("\x1b[6 q"), undefined); // an unavailable terminal cannot crash startup.
    owner.written = true;
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const current = cursorOwners.get(tui);
    if (!current) return;
    current.refs = Math.max(0, current.refs - 1);
    if (current.refs > 0) return;
    cursorOwners.delete(tui);
    if (!current.written) return;
    attempt(() => tui.setShowHardwareCursor(current.previous), undefined); // restore is best effort.
    attempt(() => tui.terminal.write("\x1b[0 q"), undefined); // the terminal may already be closed.
  };
}

export class PiutifyEditor extends CustomEditor {
  private contentRows = 1;
  private cache?: EditorRenderCache;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, private readonly getTheme: () => Theme) {
    super(tui, theme, keybindings, { paddingX: 0 });
  }

  override setPaddingX(_padding: number): void { super.setPaddingX(0); }
  protected override renderTopBorder(): string { return topBorder; }
  protected override renderBottomBorder(): string { return bottomBorder; }

  private matchesCache(width: number, theme: Theme | undefined, text: string, cursorLine: number, cursorCol: number): boolean {
    const cache = this.cache;
    return cache !== undefined
      && cache.width === width
      && cache.rows === this.tui.terminal.rows
      && cache.focused === this.focused
      && cache.theme === themeKey(theme)
      && cache.editorTheme === Reflect.get(this, "theme")
      && cache.paddingX === Reflect.get(this, "paddingX")
      && cache.scrollOffset === Reflect.get(this, "scrollOffset")
      && cache.autocompleteState === Reflect.get(this, "autocompleteState")
      && cache.autocompleteList === Reflect.get(this, "autocompleteList")
      && cache.text === text
      && cache.cursorLine === cursorLine
      && cache.cursorCol === cursorCol;
  }

  override invalidate(): void {
    this.cache = undefined;
    super.invalidate();
  }

  override handleInput(data: string): void {
    this.cache = undefined;
    try {
      super.handleInput(data);
    } finally {
      this.cache = undefined;
    }
  }

  override render(width: number): string[] {
    width = columns(width);
    if (!width) return [];
    const prefixWidth = promptWidth(width);
    const theme = attempt(() => this.getTheme(), undefined);
    const text = this.getText();
    const cursor = this.getCursor();
    const cache = this.cache;
    if (cache && this.matchesCache(width, theme, text, cursor.line, cursor.col)) return cache.lines;
    const lines = attempt(() => super.render(width - prefixWidth), []);
    const bottom = lines.indexOf(bottomBorder);
    if (bottom > 0) this.contentRows = bottom - 1;
    const content = bottom > 0 ? lines.slice(1, bottom) : lines;
    const rendered = theme === undefined ? content : attempt(() => [
      ...content.map((line) => {
        const active = line.includes(CURSOR_MARKER) || line.includes(fakeCursorStart);
        const marker = prefixWidth ? theme.fg(active ? "success" : "dim", (active ? ">" : "|") + " ".repeat(prefixWidth - 1)) : "";
        return truncateToWidth(marker + theme.fg("text", line), width, "");
      }),
      ...(bottom > 0 ? lines.slice(bottom + 1) : []),
    ], content);
    this.cache = {
      width,
      rows: this.tui.terminal.rows,
      focused: this.focused,
      theme: themeKey(theme),
      editorTheme: Reflect.get(this, "theme"),
      paddingX: Reflect.get(this, "paddingX"),
      scrollOffset: Reflect.get(this, "scrollOffset"),
      autocompleteState: Reflect.get(this, "autocompleteState"),
      autocompleteList: Reflect.get(this, "autocompleteList"),
      text,
      cursorLine: cursor.line,
      cursorCol: cursor.col,
      lines: rendered,
    };
    return rendered;
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return rescue(() => {
      const eventWidth = Math.max(1, columns(event.width));
      const prefixWidth = promptWidth(eventWidth);
      const row = event.y < this.contentRows ? 1 : 2;
      this.cache = undefined;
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
