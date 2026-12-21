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
import { branchMessages, TranscriptRenderer, type TranscriptMessage } from "../tui/transcript.ts";
import { ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE } from "../session.ts";
import { isRecord } from "../util.ts";

const STATUS: Record<Child["status"], { icon: string; color: Parameters<Theme["fg"]>[0] }> = {
  idle: { icon: "○", color: "muted" }, running: { icon: "●", color: "muted" },
  done: { icon: "✓", color: "success" }, paused: { icon: "Ⅱ", color: "muted" },
  interrupted: { icon: "!", color: "muted" }, error: { icon: "×", color: "error" },
};

const OVERLAY_MAX_HEIGHT = "90%";
const overlayBudget = (rows: number): number =>
  Math.max(1, Math.min(rows, Math.floor((rows * 90) / 100)));

interface TranscriptGroup {
  messages: TranscriptMessage[];
  renderer: TranscriptRenderer;
  container: Container;
  unresolved: Set<string>;
}

interface ChildTranscript {
  child: Child;
  manager: Child["manager"];
  revision: number;
  entryCount: number;
  branchLength: number;
  committed: Container;
  pending?: TranscriptGroup;
  streamingRenderer: TranscriptRenderer;
  streamingContainer: Container;
  streamingSource?: TranscriptMessage;
  errorText: Text;
}

function isToolCallPart(part: unknown): part is { id: string } {
  return isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string" && isRecord(part.arguments);
}

export class SubagentsWindow implements Component {
  focused = false;
  readonly capturesViewportInput = true;
  private list?: SelectList;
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
  private listSource?: Child[];
  private listPageSize = 0;
  private transcript = new Container();
  private transcripts = new Map<string, ChildTranscript>();
  private mountedTranscript?: ChildTranscript;
  private unsubscribe: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(
    private agents: Subagents, private tui: TUI, private theme: Theme,
    private keys: KeybindingsManager, private done: () => void, private hideThinking: boolean,
  ) {
    this.unsubscribe = agents.subscribe(this.onAgentsChanged.bind(this));
    try { this.syncTimer(agents.list()); } catch { /* an agent list failure must not escape construction. */ }
  }

  private onAgentsChanged(): void {
    try { this.syncTimer(this.agents.list()); } catch { /* an agent list failure must not escape notification. */ }
    this.requestRender();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    try { clearInterval(this.timer); } catch { /* timer teardown is best effort. */ }
    this.timer = undefined;
  }

  private syncTimer(children: Child[]): void {
    if (this.disposed) return;
    if (children.some((child) => child.status === "running")) {
      if (this.timer !== undefined) return;
      this.timer = setInterval(() => {
        try {
          const current = this.agents.list();
          if (current.some((child) => child.status === "running")) this.requestRender();
          else this.clearTimer();
        } catch { this.clearTimer(); }
      }, 1000);
      this.timer.unref();
    } else {
      this.clearTimer();
    }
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

  private findLive(id: string | undefined): Child | undefined {
    return id === undefined ? undefined : this.byId.get(id);
  }

  private cancelInput(): void {
    this.input = undefined;
  }

  private syncList(children: Child[]): void {
    this.syncTimer(children);
    const changed = children.length !== this.liveList.length
      || children.some((child, index) => child !== this.liveList[index]);
    if (!changed) return;
    this.liveList = [...children];
    this.byId = new Map(children.map((child) => [child.id, child]));
    for (const id of this.transcripts.keys()) {
      if (!this.byId.has(id)) this.transcripts.delete(id);
    }
    this.cancelInput();
  }

  private resolveSelection(children: Child[]): Child | undefined {
    const selected = this.findLive(this.selectedId);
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

  private validateInput(_children: Child[]): void {
    if (!this.input) return;
    const target = this.findLive(this.input.childId);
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
      const interruptTarget = matchesKey(data, "i") ? this.findLive(this.selectedId) : undefined;
      if (this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
        this.done();
      } else if (matchesKey(data, "r")) {
        const child = this.findLive(this.selectedId);
        if (child) {
          if (child.run || child.status === "running") {
            this.error = `${child.id} is running`;
          } else {
            const control = new Input({ prompt: "› " });
            const entry = { control, childId: child.id };
            this.input = entry;
            control.onSubmit = (text) => {
              if (this.input !== entry) return;
              this.cancelInput();
              this.error = "";
              const liveChildren = this.agents.list();
              this.syncList(liveChildren);
              const target = this.findLive(entry.childId);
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
          }
        }
      } else if (interruptTarget?.run) {
        void this.agents.interrupt(interruptTarget).catch((error) => this.reportError(error));
      } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
        this.rightFocus = !this.rightFocus;
      } else if (this.keys.matches(data, "app.message.copy")) {
        if (this.tui instanceof TuiAltScreen && this.tui.hasActiveSelection()) {
          void this.tui.copyActiveSelectionToClipboard().catch((error) => this.reportError(error));
        }
      } else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
        this.scrollBy((matchesKey(data, "pageUp") ? -1 : 1) * Math.max(1, Math.floor(this.pageSize / 2)));
      } else if (matchesKey(data, "home") || matchesKey(data, "end")) {
        if (matchesKey(data, "home")) Object.assign(this, { scroll: 0, follow: false });
        else this.follow = true;
      } else if (this.rightFocus && (this.keys.matches(data, "tui.select.up") || this.keys.matches(data, "tui.select.down"))) {
        this.scrollBy(this.keys.matches(data, "tui.select.up") ? -1 : 1);
      } else if (this.rightFocus && matchesKey(data, "left")) {
        this.rightFocus = false;
      } else if (!this.rightFocus) {
        this.list?.handleInput(data);
      }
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

  private newRenderer(): TranscriptRenderer {
    return new TranscriptRenderer({ tui: this.tui, hideThinking: this.hideThinking });
  }

  private createTranscript(child: Child): ChildTranscript {
    return {
      child, manager: child.manager, revision: -1, entryCount: -1, branchLength: 0,
      committed: new Container(), pending: undefined,
      streamingRenderer: this.newRenderer(), streamingContainer: new Container(),
      streamingSource: undefined, errorText: new Text("", 1, 0),
    };
  }

  private startGroup(cache: ChildTranscript): TranscriptGroup {
    const group: TranscriptGroup = {
      messages: [], renderer: this.newRenderer(), container: new Container(), unresolved: new Set(),
    };
    cache.committed.addChild(group.container);
    cache.pending = group;
    return group;
  }

  private renderGroup(child: Child, group: TranscriptGroup): void {
    group.container.clear();
    group.renderer.render(group.container, group.messages, {
      cwd: child.manager.getCwd(),
      resolveTool: child.session?.getToolDefinition.bind(child.session),
    });
  }

  private commitGroup(cache: ChildTranscript): void {
    cache.pending = undefined;
  }

  private pushMessage(cache: ChildTranscript, child: Child, message: TranscriptMessage): void {
    const role = (message as { role?: unknown }).role;
    if (role === USER_ROLE) {
      this.commitGroup(cache);
      const group = this.startGroup(cache);
      group.messages.push(message);
      this.renderGroup(child, group);
      this.commitGroup(cache);
      return;
    }
    if (role === ASSISTANT_ROLE) {
      if (cache.pending && cache.pending.unresolved.size === 0) this.commitGroup(cache);
      const group = cache.pending ?? this.startGroup(cache);
      group.messages.push(message);
      const content = (message as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (isToolCallPart(part)) group.unresolved.add(part.id);
        }
      }
      this.renderGroup(child, group);
      if (group.unresolved.size === 0) this.commitGroup(cache);
      return;
    }
    if (role === TOOL_RESULT_ROLE) {
      const group = cache.pending ?? this.startGroup(cache);
      group.messages.push(message);
      const id = (message as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string") group.unresolved.delete(id);
      this.renderGroup(child, group);
      if (group.unresolved.size === 0) this.commitGroup(cache);
      return;
    }
    if (cache.pending) {
      const group = cache.pending;
      group.messages.push(message);
      this.renderGroup(child, group);
      if (group.unresolved.size === 0) this.commitGroup(cache);
    } else {
      const group = this.startGroup(cache);
      group.messages.push(message);
      this.renderGroup(child, group);
      this.commitGroup(cache);
    }
  }

  private updateTranscript(child: Child): void {
    let cache = this.transcripts.get(child.id);
    if (!cache || cache.child !== child || cache.manager !== child.manager) {
      cache = this.createTranscript(child);
      this.transcripts.set(child.id, cache);
    }
    if (child.revision !== cache.revision || cache.entryCount === -1) {
      const entryCount = child.manager.getEntryCount();
      if (entryCount !== cache.entryCount) {
        const branch = child.manager.getBranch();
        if (branch.length < cache.branchLength) {
          cache = this.createTranscript(child);
          this.transcripts.set(child.id, cache);
        }
        if (branch.length > cache.branchLength) {
          const messages = branchMessages(branch.slice(cache.branchLength));
          cache.branchLength = branch.length;
          for (const message of messages) this.pushMessage(cache, child, message);
        }
        cache.entryCount = entryCount;
      }
      cache.revision = child.revision;
      if (child.streaming) {
        if (cache.streamingSource !== child.streaming) {
          cache.streamingRenderer.reset();
          cache.streamingSource = child.streaming;
        }
        cache.streamingContainer.clear();
        cache.streamingRenderer.render(cache.streamingContainer, [child.streaming], {
          cwd: child.manager.getCwd(),
          streaming: child.streaming,
          resolveTool: child.session?.getToolDefinition.bind(child.session),
        });
      } else if (cache.streamingSource !== undefined) {
        cache.streamingSource = undefined;
        cache.streamingRenderer.reset();
        cache.streamingContainer.clear();
      }
    }
    if (this.mountedTranscript !== cache) {
      this.transcript.clear();
      this.transcript.addChild(cache.committed);
      this.transcript.addChild(cache.streamingContainer);
      this.transcript.addChild(cache.errorText);
      this.mountedTranscript = cache;
    }
    cache.errorText.setText(child.error ?? "");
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
      let header: string;
      const body: string[] = [];
      if (!selected) {
        this.list = undefined;
        this.listSource = undefined;
        this.listPageSize = 0;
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
        if (!this.list || this.listSource !== this.liveList || this.listPageSize !== this.pageSize) {
          this.listSource = this.liveList;
          this.listPageSize = this.pageSize;
          this.list = new SelectList(this.liveList.map((entry) => ({ value: entry.id, label: entry.id })), Math.max(1, this.pageSize - 1), {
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
            const next = this.findLive(item.value);
            const nextId = next?.id;
            if (nextId !== this.selectedId) {
              Object.assign(this, { selectedId: nextId, scroll: 0, follow: true, error: "" });
              this.cancelInput();
              if (this.tui instanceof TuiAltScreen) this.tui.resetTextSelection();
            }
          };
          this.list.onSelect = () => (this.rightFocus = true);
          this.list.onCancel = this.done;
          this.list.setSelectedIndex(Math.max(0, this.liveList.findIndex((entry) => entry.id === this.selectedId)));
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
        this.updateTranscript(child);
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
    this.disposed = true;
    this.clearTimer();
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
