import {
  type ExtensionCommandContext, type KeybindingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container, Input, SelectList, Text, TuiAltScreen, matchesKey, sliceByColumn, truncateToWidth, visibleWidth,
  type Component, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { type Child, elapsedTime, Subagents } from "./subagents.ts";
import { borderText, frameRow } from "../tui/chrome.ts";
import { formatDuration } from "../format.ts";
import { branchMessages, TranscriptRenderer } from "../tui/transcript.ts";

class Transcript {
  readonly content = new Container();
  private child?: Child;
  private revision = -1;
  private renderer: TranscriptRenderer;

  constructor(tui: TUI, hideThinking: boolean) {
    this.renderer = new TranscriptRenderer({ tui, hideThinking });
  }

  update(child: Child | undefined): void {
    if (child === this.child && child?.revision === this.revision) return;
    if (child !== this.child) this.renderer.reset();
    this.child = child;
    this.revision = child?.revision ?? -1;
    this.content.clear();
    if (!child) { this.content.addChild(new Text("no subagents", 0, 0)); return; }
    try {
      const messages = branchMessages(child.manager.getBranch());
      if (child.streaming) messages.push(child.streaming);
      this.renderer.render(this.content, messages, {
        cwd: child.manager.getCwd(),
        streaming: child.streaming,
        resolveTool: (name) => child.session?.getToolDefinition(name),
      });
      if (child.error) this.content.addChild(new Text(child.error, 1, 0));
    } catch {
      this.content.clear();
      this.content.addChild(new Text("transcript unavailable", 0, 0));
    }
  }

  invalidate(): void {
    try { this.content.invalidate(); } catch { /* a malformed entry cannot break invalidation. */ }
  }
}

const STATUS: Record<Child["status"], { icon: string; color: Parameters<Theme["fg"]>[0] }> = {
  idle: { icon: "○", color: "muted" }, running: { icon: "●", color: "muted" },
  done: { icon: "✓", color: "success" }, paused: { icon: "Ⅱ", color: "muted" },
  interrupted: { icon: "!", color: "muted" }, error: { icon: "×", color: "error" },
};

export class SubagentsWindow implements Component {
  focused = false;
  readonly capturesViewportInput = true;
  private list?: SelectList;
  private signature = "";
  private selected?: Child;
  private scroll = 0;
  private follow = true;
  private rightFocus = false;
  private input?: { control: Input; child: Child };
  private error = "";
  private leftWidth = 0;
  private pageSize = 1;
  private transcript: Transcript;
  private unsubscribe: () => void;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private agents: Subagents, private tui: TUI, private theme: Theme,
    private keys: KeybindingsManager, private done: () => void, hideThinking: boolean,
  ) {
    this.transcript = new Transcript(tui, hideThinking);
    this.unsubscribe = agents.subscribe(() => this.requestRender());
    this.timer = setInterval(() => {
      try {
        if (agents.list().some((child) => child.status === "running")) this.requestRender();
      } catch { /* an agent list failure must not escape the timer. */ }
    }, 1000);
    this.timer.unref();
  }

  private requestRender(): void {
    try { this.tui.requestRender(); } catch { /* a torn-down renderer cannot block state updates. */ }
  }

  private reportError(error: unknown): void {
    try { this.error = error instanceof Error ? error.message : String(error); } catch { this.error = "subagent window error"; }
    this.requestRender();
  }

  private syncList(children: Child[]): void {
    const signature = JSON.stringify([this.pageSize, children.map((child) => [child.id, child.persona.name, child.status])]);
    if (signature === this.signature && this.list) return;
    this.signature = signature;
    const selectedId = this.selected?.id;
    const byId = new Map(children.map((child) => [child.id, child]));
    this.list = new SelectList(children.map((child) => ({ value: child.id, label: child.id })), Math.max(1, this.pageSize - 1), {
      selectedPrefix: (text) => text,
      selectedText: (text) => text,
      description: (text) => this.theme.fg("muted", text), scrollInfo: (text) => this.theme.fg("dim", text), noMatch: (text) => text,
    }, {
      truncatePrimary: ({ item, maxWidth, isSelected }) => {
        const child = byId.get(item.value)!;
        const prefix = isSelected ? "→ " : "";
        const mark = STATUS[child.status];
        const icon = this.theme.fg(mark.color, mark.icon);
        const personaWidth = maxWidth >= 22 ? Math.min(12, Math.floor(maxWidth * 0.4)) : 0;
        const nameWidth = Math.max(0, maxWidth - visibleWidth(prefix) - 2 - (personaWidth ? personaWidth + 1 : 0));
        const name = truncateToWidth(child.id, nameWidth, "…", true);
        const personaName = truncateToWidth(child.persona.name, personaWidth, "…");
        const persona = personaWidth ? ` ${" ".repeat(Math.max(0, personaWidth - visibleWidth(personaName)))}${this.theme.fg("muted", personaName)}` : "";
        return `${prefix}${icon} ${this.theme.fg("text", isSelected ? this.theme.bold(name) : name)}${persona}`;
      },
    });
    this.list.onSelectionChange = (item) => {
      const next = byId.get(item.value);
      if (next === this.selected) return;
      this.selected = next;
      this.scroll = 0;
      this.follow = true;
      this.error = "";
      if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
    };
    this.list.onSelect = () => { this.rightFocus = true; };
    this.list.onCancel = this.done;
    this.list.setSelectedIndex(Math.max(0, children.findIndex((child) => child.id === selectedId)));
    this.selected = byId.get(this.list.getSelectedItem()?.value ?? "");
  }

  private beginResume(): void {
    const child = this.selected;
    if (!child) return;
    if (child.run) { this.error = `${child.id} is running`; return; }
    const control = new Input({ prompt: "› " });
    this.input = { control, child };
    control.onSubmit = (text) => {
      this.input = undefined;
      this.error = "";
      void this.agents.resume(child, text).catch((error) => this.reportError(error));
    };
    control.onEscape = () => { this.input = undefined; };
  }

  private scrollBy(lines: number): void {
    this.scroll = Math.max(0, this.scroll + lines);
    this.follow = false;
  }

  handleInput(data: string): void {
    try {
      this.handleKey(data);
    } catch (error) {
      this.reportError(error);
    }
  }

  private handleKey(data: string): void {
    if (this.input) this.input.control.handleInput(data);
    else if (this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) this.done();
    else if (matchesKey(data, "r")) this.beginResume();
    else if (matchesKey(data, "i") && this.selected?.run) {
      void this.agents.interrupt(this.selected).catch((error) => this.reportError(error));
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) this.rightFocus = !this.rightFocus;
    else if (this.keys.matches(data, "app.message.copy")) {
      if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection()) {
        void this.tui.copyActiveSelectionToClipboard().catch((error) => this.reportError(error));
      }
    } else if (matchesKey(data, "pageUp")) this.scrollBy(-Math.max(1, Math.floor(this.pageSize / 2)));
    else if (matchesKey(data, "pageDown")) this.scrollBy(Math.max(1, Math.floor(this.pageSize / 2)));
    else if (matchesKey(data, "home")) { this.scroll = 0; this.follow = false; }
    else if (matchesKey(data, "end")) this.follow = true;
    else if (this.rightFocus) {
      if (this.keys.matches(data, "tui.select.up")) this.scrollBy(-1);
      else if (this.keys.matches(data, "tui.select.down")) this.scrollBy(1);
      else if (matchesKey(data, "left")) this.rightFocus = false;
    } else this.list?.handleInput(data);
    this.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    try {
      return this.handleMouseEvent(event);
    } catch {
      return undefined;
    }
  }

  private handleMouseEvent(event: TuiMouseEvent) {
    if (event.x > 0 && event.x <= this.leftWidth) {
      if (event.type !== "wheel" && (event.y < 1 || event.y >= this.pageSize + 1)) return undefined;
      this.rightFocus = false;
      const result = this.list?.handleMouse({ ...event, x: event.x - 2, y: event.y - 1, width: Math.max(1, this.leftWidth - 2), height: this.pageSize });
      if (result?.handled) this.requestRender();
      return result;
    }
    if (event.type === "wheel") {
      this.scrollBy(event.wheelDelta ?? 0);
      this.requestRender();
      return { handled: true };
    }
    if (event.type === "click" && event.button === "left") {
      this.rightFocus = true;
      this.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    try {
      return this.renderWindow(width);
    } catch {
      return width > 0 ? [truncateToWidth("subagents unavailable", width)] : [];
    }
  }

  private renderWindow(width: number): string[] {
    if (width < 8) return [truncateToWidth("subagents", width)];
    const children = this.agents.list();
    const height = Math.max(8, Math.floor(this.tui.terminal.rows * 0.84));
    this.pageSize = Math.max(1, height - (this.input ? 4 : 2));
    const inner = width - 2;
    this.leftWidth = Math.min(42, Math.max(14, Math.floor(inner * 0.32)), Math.max(1, inner - 12));
    const rightWidth = Math.max(1, inner - this.leftWidth - 1);
    const fit = (text: string, columns: number) => truncateToWidth(text, columns, "…", true);
    const border = (text: string) => this.theme.fg("dim", text);
    const full = (text = "") => frameRow(this.theme, [fit(text, inner)]);
    const columns = (left = "", right = "") => frameRow(this.theme, [fit(left, this.leftWidth), fit(right, rightWidth)]);
    const label = (text: string, focused = false) => this.theme.fg(focused ? "text" : "muted", focused ? this.theme.bold(text) : text);
    if (!children.length) {
      const title = border("╭") + borderText(this.theme, inner, label("subagents", true)) + border("╮");
      const gap = Math.max(0, Math.floor((inner - visibleWidth("no subagents")) / 2));
      const bottom = border("╰") + borderText(this.theme, inner, "", label("esc close")) + border("╯");
      return [title, full(), full(), full(" ".repeat(gap) + label("no subagents")), full(), full(), bottom];
    }
    this.syncList(children);
    const child = this.selected;
    const time = child?.finishedAt ?? Date.now();
    const elapsed = !child || (child.startedAt === undefined && child.elapsedMs === undefined) ? "—" : formatDuration(elapsedTime(child, time));
    const activity = child ? `last tool: ${child.lastToolAt === undefined ? "—" : `${formatDuration(time - child.lastToolAt)} ago`}` : "";
    const timing = activity && rightWidth >= visibleWidth(activity) + visibleWidth(elapsed) + 10 ? `${activity} · ${elapsed}` : elapsed;
    const identity = child ? truncateToWidth(`${child.id} · ${child.persona.name}`, Math.max(0, rightWidth - visibleWidth(timing) - 7), "…") : "";
    const top = border("╭") + borderText(this.theme, this.leftWidth, label(`subagents · ${children.length}`, !this.rightFocus))
      + border("┬") + borderText(this.theme, rightWidth, label(identity, this.rightFocus), label(timing)) + border("╮");
    const lines = [top];
    // selectlist reserves two columns each for its prefix and trailing padding.
    const left = this.list?.render(Math.max(1, this.leftWidth + 2)).map((line) => sliceByColumn(line, 2, Math.max(0, this.leftWidth - 2))) ?? [];
    this.transcript.update(child);
    const textWidth = Math.max(1, rightWidth - 3);
    const right = this.transcript.content.render(textWidth);
    const maximum = Math.max(0, right.length - this.pageSize);
    this.scroll = this.follow ? maximum : Math.min(maximum, this.scroll);
    if (this.scroll === maximum) this.follow = true;
    const thumbSize = Math.max(1, Math.floor(this.pageSize * this.pageSize / Math.max(1, right.length)));
    const thumbStart = Math.round((this.scroll / Math.max(1, maximum)) * (this.pageSize - thumbSize));
    for (let index = 0; index < this.pageSize; index++) {
      const inThumb = index >= thumbStart && index < thumbStart + thumbSize;
      const scrollbar = maximum ? this.theme.fg(inThumb ? "muted" : "dim", inThumb ? "┃" : "│") : " ";
      const content = right.length ? right[this.scroll + index] ?? "" : index === Math.floor(this.pageSize / 2) ? this.theme.fg("dim", "no messages") : "";
      lines.push(columns(` ${fit(left[index] ?? "", Math.max(0, this.leftWidth - 2))} `, ` ${fit(content, textWidth)} ${scrollbar}`));
    }
    if (this.input) {
      const { control, child } = this.input;
      control.focused = this.focused;
      const action = control.getValue().trim() ? "enter send" : "enter wake";
      lines.push(border("├") + borderText(this.theme, this.leftWidth, label(`resume ${child.id}`, true))
        + border("┴") + borderText(this.theme, rightWidth, "", label(`${action} · esc cancel`)) + border("┤"));
      lines.push(full(` ${control.render(Math.max(1, inner - 2))[0] ?? ""}`));
      lines.push(border(`╰${"─".repeat(inner)}╯`));
    } else {
      const navigation = this.leftWidth >= 26 ? "↑↓ select · tab focus" : this.leftWidth >= 16 ? "↑↓ · tab focus" : "tab";
      const stop = this.selected?.run ? " · i interrupt" : "";
      const controls = rightWidth >= 60 ? `pgup/pgdn scroll · r resume${stop} · esc close` : rightWidth >= 32 ? `r resume${stop} · esc close` : `r${this.selected?.run ? " · i" : ""} · esc`;
      lines.push(border("╰") + borderText(this.theme, this.leftWidth, label(navigation))
        + border("┴") + borderText(this.theme, rightWidth, label(this.error || controls)) + border("╯"));
    }
    return lines;
  }

  invalidate(): void {
    try { this.list?.invalidate(); } catch { /* keep invalidating the rest of the window. */ }
    try { this.transcript.invalidate(); } catch { /* keep invalidating the rest of the window. */ }
    try { this.input?.control.invalidate(); } catch { /* keep the window usable. */ }
  }

  dispose(): void {
    try { clearInterval(this.timer); } catch { /* release the subscription regardless. */ }
    try { this.unsubscribe(); } catch { /* window teardown is best effort. */ }
  }
}

export async function showSubagents(agents: Subagents, ctx: ExtensionCommandContext, hideThinking: boolean): Promise<void> {
  if (ctx.mode !== "tui") { ctx.ui.notify("/subagents requires interactive mode", "error"); return; }
  await ctx.ui.custom<void>((tui, theme, keys, done) => new SubagentsWindow(agents, tui, theme, keys, done, hideThinking), {
    overlay: true, overlayOptions: { anchor: "center", width: "94%", maxHeight: "90%" },
  });
}
