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
  private transcript = new Container();
  private transcriptChild?: Child;
  private transcriptRevision = -1;
  private renderer: TranscriptRenderer;
  private unsubscribe: () => void;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private agents: Subagents, private tui: TUI, private theme: Theme,
    private keys: KeybindingsManager, private done: () => void, hideThinking: boolean,
  ) {
    this.renderer = new TranscriptRenderer({ tui, hideThinking });
    this.unsubscribe = agents.subscribe(this.requestRender.bind(this));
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
    this.error = error instanceof Error ? error.message : String(error);
    this.requestRender();
  }

  private scrollBy(lines: number): void {
    Object.assign(this, { scroll: Math.max(0, this.scroll + lines), follow: false });
  }

  handleInput(data: string): void {
    try {
      if (this.input) this.input.control.handleInput(data);
      else {
        ([
          [this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c"), this.done],
          [matchesKey(data, "r"), () => {
            const child = this.selected;
            if (!child) return;
            if (child.run) {
              this.error = `${child.id} is running`;
              return;
            }
            const control = new Input({ prompt: "› " });
            this.input = { control, child };
            control.onSubmit = (text) => {
              Object.assign(this, { input: undefined, error: "" });
              void this.agents.resume(child, text).catch((error) => this.reportError(error));
            };
            control.onEscape = () => (this.input = undefined);
          }],
          [matchesKey(data, "i") && !!this.selected?.run, () => {
            void this.agents.interrupt(this.selected!).catch((error) => this.reportError(error));
          }],
          [matchesKey(data, "tab") || matchesKey(data, "shift+tab"), () => (this.rightFocus = !this.rightFocus)],
          [this.keys.matches(data, "app.message.copy"), () => {
            if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection()) {
              void this.tui.copyActiveSelectionToClipboard().catch((error) => this.reportError(error));
            }
          }],
          [matchesKey(data, "pageUp") || matchesKey(data, "pageDown"),
            () => this.scrollBy((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, Math.floor(this.pageSize / 2)))],
          [matchesKey(data, "home") || matchesKey(data, "end"),
            () => matchesKey(data, "home") ? Object.assign(this, { scroll: 0, follow: false }) : (this.follow = true)],
          [this.rightFocus && (this.keys.matches(data, "tui.select.up") || this.keys.matches(data, "tui.select.down")),
            () => this.scrollBy(this.keys.matches(data, "tui.select.up") ? -1 : 1)],
          [this.rightFocus && matchesKey(data, "left"), () => { this.rightFocus = false; }],
          [!this.rightFocus, () => this.list?.handleInput(data)],
        ] as [boolean, () => void][]).find((entry) => entry[0])?.[1]?.();
      }
      this.requestRender();
    } catch (error) { this.reportError(error); }
  }

  handleMouse(event: TuiMouseEvent) {
    try {
      if (event.x > 0 && event.x <= this.leftWidth) {
        if (event.type !== "wheel" && (event.y < 1 || event.y >= this.pageSize + 1)) return undefined;
        this.rightFocus = false;
        const result = this.list?.handleMouse({ ...event, x: event.x - 2, y: event.y - 1, width: Math.max(1, this.leftWidth - 2), height: this.pageSize });
        if (result?.handled) this.requestRender();
        return result;
      }
      if (event.type === "wheel" || (event.type === "click" && event.button === "left")) {
        if (event.type === "wheel") this.scrollBy(event.wheelDelta ?? 0);
        else this.rightFocus = true;
        this.requestRender();
        return { handled: true };
      }
      return undefined;
    } catch { return undefined; }
  }

  render(width: number): string[] {
    try {
      if (width < 8) return [truncateToWidth("subagents", width)];
      const children = this.agents.list();
      this.pageSize = Math.max(1, Math.max(8, Math.floor(this.tui.terminal.rows * 0.84)) - (this.input ? 4 : 2));
      const inner = width - 2;
      this.leftWidth = Math.min(42, Math.max(14, Math.floor(inner * 0.32)), Math.max(1, inner - 12));
      const rightWidth = Math.max(1, inner - this.leftWidth - 1);
      const full = (text = "") => frameRow(this.theme, [truncateToWidth(text, inner, "…", true)]);
      const label = (text: string, focused = false) => this.theme.fg(focused ? "text" : "muted", focused ? this.theme.bold(text) : text);
      const frame = (
        corners: readonly [string, string],
        panes: readonly (readonly [number, string?, string?])[],
        separator = "",
      ) =>
        this.theme.fg("dim", corners[0])
        + panes.map((pane) => borderText(this.theme, pane[0], pane[1], pane[2])).join(this.theme.fg("dim", separator))
        + this.theme.fg("dim", corners[1]);
      if (!children.length) {
        return [
          frame(["╭", "╮"], [[inner, label("subagents", true)]]), full(), full(),
          full(" ".repeat(Math.max(0, Math.floor((inner - visibleWidth("no subagents")) / 2))) + label("no subagents")), full(), full(),
          frame(["╰", "╯"], [[inner, "", label("esc close")]]),
        ];
      }
      const signature = JSON.stringify([this.pageSize, children.map((child) => [child.id, child.persona.name, child.status])]);
      if (signature !== this.signature || !this.list) {
        this.signature = signature;
        const byId = new Map(children.map((child) => [child.id, child]));
        this.list = new SelectList(children.map((child) => ({ value: child.id, label: child.id })), Math.max(1, this.pageSize - 1), {
          selectedPrefix: String, selectedText: String, description: this.theme.fg.bind(this.theme, "muted"),
          scrollInfo: this.theme.fg.bind(this.theme, "dim"), noMatch: String,
        }, {
          truncatePrimary: (option) => {
            const child = byId.get(option.item.value)!;
            const prefix = option.isSelected ? "→ " : "";
            const mark = STATUS[child.status];
            const personaWidth = option.maxWidth >= 22 ? Math.min(12, Math.floor(option.maxWidth * 0.4)) : 0;
            const nameWidth = Math.max(0, option.maxWidth - visibleWidth(prefix) - 2 - (personaWidth ? personaWidth + 1 : 0));
            const name = truncateToWidth(child.id, nameWidth, "…", true);
            const personaName = truncateToWidth(child.persona.name, personaWidth, "…");
            const persona = personaWidth
              ? ` ${" ".repeat(Math.max(0, personaWidth - visibleWidth(personaName)))}${this.theme.fg("muted", personaName)}`
              : "";
            return `${prefix}${this.theme.fg(mark.color, mark.icon)} ${this.theme.fg("text", option.isSelected ? this.theme.bold(name) : name)}${persona}`;
          },
        });
        this.list.onSelectionChange = (item) => {
          const next = byId.get(item.value);
          if (next !== this.selected) {
            Object.assign(this, { selected: next, scroll: 0, follow: true, error: "" });
            if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
          }
        };
        this.list.onSelect = () => (this.rightFocus = true);
        this.list.onCancel = this.done;
        this.list.setSelectedIndex(Math.max(0, children.findIndex((child) => child.id === this.selected?.id)));
        this.selected = byId.get(this.list.getSelectedItem()?.value ?? "");
      }
      const child = this.selected!;
      const time = child.finishedAt ?? Date.now();
      const elapsed = child.startedAt === undefined && child.elapsedMs === undefined ? "—" : formatDuration(elapsedTime(child, time));
      const activity = `last tool: ${child.lastToolAt === undefined ? "—" : `${formatDuration(time - child.lastToolAt)} ago`}`;
      const timing = rightWidth >= visibleWidth(activity) + visibleWidth(elapsed) + 10 ? `${activity} · ${elapsed}` : elapsed;
      const identity = truncateToWidth(`${child.id} · ${child.persona.name}`, Math.max(0, rightWidth - visibleWidth(timing) - 7), "…");
      const lines = [frame(["╭", "╮"], [
        [this.leftWidth, label(`subagents · ${children.length}`, !this.rightFocus)],
        [rightWidth, label(identity, this.rightFocus), label(timing)],
      ], "┬")];
      // selectlist reserves two columns each for its prefix and trailing padding.
      const left = this.list.render(Math.max(1, this.leftWidth + 2)).map((line) => sliceByColumn(line, 2, Math.max(0, this.leftWidth - 2)));
      if (child !== this.transcriptChild || child.revision !== this.transcriptRevision) {
        if (child !== this.transcriptChild) this.renderer.reset();
        this.transcriptChild = child;
        this.transcriptRevision = child.revision;
        this.transcript.clear();
        const branch = branchMessages(child.manager.getBranch());
        if (child.streaming) branch.push(child.streaming);
        this.renderer.render(this.transcript, branch, {
          cwd: child.manager.getCwd(),
          streaming: child.streaming,
          resolveTool: child.session?.getToolDefinition.bind(child.session),
        });
        if (child.error) this.transcript.addChild(new Text(child.error, 1, 0));
      }
      const textWidth = Math.max(1, rightWidth - 3);
      const right = this.transcript.render(textWidth);
      const maximum = Math.max(0, right.length - this.pageSize);
      this.scroll = this.follow ? maximum : Math.min(maximum, this.scroll);
      this.follow ||= this.scroll === maximum;
      const thumbSize = Math.max(1, Math.floor(this.pageSize * this.pageSize / Math.max(1, right.length)));
      const thumbStart = Math.round((this.scroll / Math.max(1, maximum)) * (this.pageSize - thumbSize));
      for (let index = 0; index < this.pageSize; index++) {
        const inThumb = index >= thumbStart && index < thumbStart + thumbSize;
        const scrollbar = maximum ? this.theme.fg(inThumb ? "muted" : "dim", inThumb ? "┃" : "│") : " ";
        const content = right.length
          ? right[this.scroll + index] ?? ""
          : index === Math.floor(this.pageSize / 2) ? this.theme.fg("dim", "no messages") : "";
        const leftCell = ` ${truncateToWidth(left[index] ?? "", Math.max(0, this.leftWidth - 2), "…", true)} `;
        const rightCell = ` ${truncateToWidth(content, textWidth, "…", true)} ${scrollbar}`;
        lines.push(frameRow(this.theme, [
          truncateToWidth(leftCell, this.leftWidth, "…", true),
          truncateToWidth(rightCell, rightWidth, "…", true),
        ]));
      }
      if (this.input) {
        const { control, child: inputChild } = this.input;
        control.focused = this.focused;
        const action = control.getValue().trim() ? "enter send" : "enter wake";
        lines.push(
          frame(["├", "┤"], [
            [this.leftWidth, label(`resume ${inputChild.id}`, true)],
            [rightWidth, "", label(`${action} · esc cancel`)],
          ], "┴"),
          full(` ${control.render(Math.max(1, inner - 2))[0] ?? ""}`),
          this.theme.fg("dim", `╰${"─".repeat(inner)}╯`),
        );
      } else {
        const navigation = this.leftWidth >= 26 ? "↑↓ select · tab focus" : this.leftWidth >= 16 ? "↑↓ · tab focus" : "tab";
        const stop = this.selected?.run ? " · i interrupt" : "";
        const controls = rightWidth >= 60
          ? `pgup/pgdn scroll · r resume${stop} · esc close`
          : rightWidth >= 32 ? `r resume${stop} · esc close`
          : `r${this.selected?.run ? " · i" : ""} · esc`;
        lines.push(
          frame(["╰", "╯"], [
            [this.leftWidth, label(navigation)],
            [rightWidth, label(this.error || controls)],
          ], "┴"),
        );
      }
      return lines;
    } catch {
      return width > 0 ? [truncateToWidth("subagents unavailable", width)] : [];
    }
  }

  invalidate(): void {
    for (const target of [this.list, this.transcript, this.input?.control]) {
      try { target?.invalidate(); } catch { /* a malformed entry cannot break invalidation; keep the window usable. */ }
    }
  }

  dispose(): void {
    try { clearInterval(this.timer); } catch { /* release the subscription regardless. */ }
    try { this.unsubscribe(); } catch { /* window teardown is best effort. */ }
  }
}

export async function showSubagents(agents: Subagents, ctx: ExtensionCommandContext, hideThinking: boolean): Promise<void> {
  if (ctx.mode !== "tui") return void ctx.ui.notify("/subagents requires interactive mode", "error");
  await ctx.ui.custom<void>(
    (tui, theme, keys, done) => new SubagentsWindow(agents, tui, theme, keys, done, hideThinking),
    { overlay: true, overlayOptions: { anchor: "center", width: "94%", maxHeight: "90%" } },
  );
}
