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

const OVERLAY_MAX_HEIGHT = "90%";
const overlayBudget = (rows: number): number =>
  Math.max(1, Math.min(rows, Math.floor((rows * 90) / 100)));

export class SubagentsWindow implements Component {
  focused = false;
  readonly capturesViewportInput = true;
  private list?: SelectList;
  private signature = "";
  private selectedId?: string;
  private liveList: Child[] = [];
  private byId = new Map<string, Child>();
  private scroll = 0;
  private follow = true;
  private rightFocus = false;
  private input?: { control: Input; childId: string };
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

  private findLive(id: string | undefined, children: Child[]): Child | undefined {
    return id === undefined ? undefined : children.find((child) => child.id === id);
  }

  private cancelInput(): void {
    this.input = undefined;
  }

  private syncList(children: Child[]): void {
    const changed = children.length !== this.liveList.length
      || children.some((child, index) => child !== this.liveList[index]);
    if (!changed) return;
    this.liveList = [...children];
    this.cancelInput();
  }

  private resolveSelection(children: Child[]): Child | undefined {
    const selected = this.findLive(this.selectedId, children);
    if (selected) return selected;
    if (this.selectedId !== undefined) {
      this.cancelInput();
      Object.assign(this, { scroll: 0, follow: true, error: "" });
      if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
    }
    const fallback = children[0];
    this.selectedId = fallback?.id;
    return fallback;
  }

  private validateInput(children: Child[]): void {
    if (!this.input) return;
    const target = this.findLive(this.input.childId, children);
    if (!target || target.id !== this.selectedId || target.run || target.status === "running") this.cancelInput();
  }

  handleInput(data: string): void {
    try {
      const hadInput = this.input !== undefined;
      const children = this.agents.list();
      this.syncList(children);
      this.resolveSelection(children);
      this.validateInput(children);
      if (this.input) {
        this.input.control.handleInput(data);
        this.requestRender();
        return;
      }
      if (hadInput) {
        this.requestRender();
        return;
      }
      ([
        [this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c"), this.done],
        [matchesKey(data, "r"), () => {
          const child = this.findLive(this.selectedId, children);
          if (!child) return;
          if (child.run || child.status === "running") {
            this.error = `${child.id} is running`;
            return;
          }
          const control = new Input({ prompt: "› " });
          const entry = { control, childId: child.id };
          this.input = entry;
          control.onSubmit = (text) => {
            if (this.input !== entry) return;
            this.cancelInput();
            this.error = "";
            const liveChildren = this.agents.list();
            this.syncList(liveChildren);
            const target = this.findLive(entry.childId, liveChildren);
            if (!target || target.id !== this.selectedId) {
              this.error = `${entry.childId} is no longer selected`;
              this.requestRender();
              return;
            }
            if (target.run || target.status === "running") {
              this.error = `${target.id} is running`;
              this.requestRender();
              return;
            }
            void this.agents.resume(target, text).catch((error) => this.reportError(error));
          };
          control.onEscape = () => {
            if (this.input === entry) this.cancelInput();
          };
        }],
        [matchesKey(data, "i") && !!this.findLive(this.selectedId, children)?.run, () => {
          const child = this.findLive(this.selectedId, children);
          if (child) void this.agents.interrupt(child).catch((error) => this.reportError(error));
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
      this.requestRender();
    } catch (error) { this.reportError(error); }
  }

  handleMouse(event: TuiMouseEvent) {
    try {
      const children = this.agents.list();
      this.syncList(children);
      this.resolveSelection(children);
      this.validateInput(children);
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
      this.syncList(children);
      const selected = this.resolveSelection(children);
      this.validateInput(children);
      const maxHeight = overlayBudget(this.tui.terminal.rows);
      const input = this.input;
      this.pageSize = Math.max(0, maxHeight - (input ? 4 : 2));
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
      this.byId = new Map(children.map((child) => [child.id, child]));
      let header: string;
      const body: string[] = [];
      if (!selected) {
        this.list = undefined;
        this.signature = "";
        header = frame(["╭", "╮"], [[inner, label("subagents", true)]]);
        const bodyRows = Math.min(5, this.pageSize);
        const messageRow = Math.floor(bodyRows / 2);
        const message = label("no subagents");
        const padding = " ".repeat(Math.max(0, Math.floor((inner - visibleWidth("no subagents")) / 2)));
        for (let index = 0; index < bodyRows; index++) {
          body.push(index === messageRow ? full(padding + message) : full());
        }
      } else {
        const child = selected;
        const signature = JSON.stringify([this.pageSize, children.map((entry) => entry.id)]);
        if (signature !== this.signature || !this.list) {
          this.signature = signature;
          this.list = new SelectList(children.map((entry) => ({ value: entry.id, label: entry.id })), Math.max(1, this.pageSize - 1), {
            selectedPrefix: String, selectedText: String, description: this.theme.fg.bind(this.theme, "muted"),
            scrollInfo: this.theme.fg.bind(this.theme, "dim"), noMatch: String,
          }, {
            truncatePrimary: (option) => {
              const live = this.byId.get(option.item.value);
              const prefix = option.isSelected ? "→ " : "";
              if (!live) return `${prefix}${truncateToWidth(option.text, Math.max(0, option.maxWidth - visibleWidth(prefix)), "…", true)}`;
              const mark = STATUS[live.status];
              const personaWidth = option.maxWidth >= 22 ? Math.min(12, Math.floor(option.maxWidth * 0.4)) : 0;
              const nameWidth = Math.max(0, option.maxWidth - visibleWidth(prefix) - 2 - (personaWidth ? personaWidth + 1 : 0));
              const name = truncateToWidth(live.id, nameWidth, "…", true);
              const personaName = truncateToWidth(live.persona.name, personaWidth, "…");
              const persona = personaWidth
                ? ` ${" ".repeat(Math.max(0, personaWidth - visibleWidth(personaName)))}${this.theme.fg("muted", personaName)}`
                : "";
              return `${prefix}${this.theme.fg(mark.color, mark.icon)} ${this.theme.fg("text", option.isSelected ? this.theme.bold(name) : name)}${persona}`;
            },
          });
          this.list.onSelectionChange = (item) => {
            const liveChildren = this.agents.list();
            this.syncList(liveChildren);
            const next = this.findLive(item.value, liveChildren);
            const nextId = next?.id;
            if (nextId !== this.selectedId) {
              Object.assign(this, { selectedId: nextId, scroll: 0, follow: true, error: "" });
              this.cancelInput();
              if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
            }
          };
          this.list.onSelect = () => (this.rightFocus = true);
          this.list.onCancel = this.done;
          this.list.setSelectedIndex(Math.max(0, children.findIndex((entry) => entry.id === this.selectedId)));
        }
        const time = child.finishedAt ?? Date.now();
        const elapsed = child.startedAt === undefined && child.elapsedMs === undefined ? "—" : formatDuration(elapsedTime(child, time));
        const activity = `last tool: ${child.lastToolAt === undefined ? "—" : `${formatDuration(time - child.lastToolAt)} ago`}`;
        const timing = rightWidth >= visibleWidth(activity) + visibleWidth(elapsed) + 10 ? `${activity} · ${elapsed}` : elapsed;
        const identity = truncateToWidth(`${child.id} · ${child.persona.name}`, Math.max(0, rightWidth - visibleWidth(timing) - 7), "…");
        header = frame(["╭", "╮"], [
          [this.leftWidth, label(`subagents · ${children.length}`, !this.rightFocus)],
          [rightWidth, label(identity, this.rightFocus), label(timing)],
        ], "┬");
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
          body.push(frameRow(this.theme, [
            truncateToWidth(leftCell, this.leftWidth, "…", true),
            truncateToWidth(rightCell, rightWidth, "…", true),
          ]));
        }
      }
      const lines = [header, ...body];
      if (input) {
        const { control, childId } = input;
        control.focused = this.focused;
        const action = control.getValue().trim() ? "enter send" : "enter wake";
        lines.push(
          frame(["├", "┤"], [
            [this.leftWidth, label(`resume ${childId}`, true)],
            [rightWidth, "", label(`${action} · esc cancel`)],
          ], "┴"),
          full(` ${control.render(Math.max(1, inner - 2))[0] ?? ""}`),
          this.theme.fg("dim", `╰${"─".repeat(inner)}╯`),
        );
      } else if (!selected) {
        lines.push(frame(["╰", "╯"], [[inner, "", label("esc close")]]));
      } else {
        const navigation = this.leftWidth >= 26 ? "↑↓ select · tab focus" : this.leftWidth >= 16 ? "↑↓ · tab focus" : "tab";
        const stop = selected.run ? " · i interrupt" : "";
        const controls = rightWidth >= 60
          ? `pgup/pgdn scroll · r resume${stop} · esc close`
          : rightWidth >= 32 ? `r resume${stop} · esc close`
          : `r${selected.run ? " · i" : ""} · esc`;
        lines.push(
          frame(["╰", "╯"], [
            [this.leftWidth, label(navigation)],
            [rightWidth, label(this.error || controls)],
          ], "┴"),
        );
      }
      return lines.length > maxHeight ? lines.slice(lines.length - maxHeight) : lines;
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
    { overlay: true, overlayOptions: { anchor: "center", width: "94%", maxHeight: OVERLAY_MAX_HEIGHT } },
  );
}
