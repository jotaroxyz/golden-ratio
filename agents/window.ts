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
import { branchMessages, sessionTranscriptContext, TranscriptRenderer, userPromptText, type TranscriptMessage } from "../tui/transcript.ts";
import { ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE } from "../session.ts";
import { sanitizeTerminal, singleLine } from "../tui/text.ts";
import { isRecord } from "../util.ts";

const STATUS: Record<Child["status"], { icon: string; color: Parameters<Theme["fg"]>[0] }> = {
  idle: { icon: "○", color: "muted" }, running: { icon: "●", color: "muted" },
  done: { icon: "✓", color: "success" }, paused: { icon: "Ⅱ", color: "muted" },
  interrupted: { icon: "!", color: "muted" }, error: { icon: "×", color: "error" },
};

const OVERLAY_MAX_HEIGHT = "90%";
const MAX_TRANSCRIPT_CACHES = 4;
const overlayBudget = (rows: number): number =>
  Math.max(1, Math.min(rows, Math.floor((rows * 90) / 100)));

interface TranscriptGroup {
  messages: TranscriptMessage[];
  userPromptOrdinal?: number;
  renderer?: TranscriptRenderer;
  container?: Container;
  unresolved: Set<string>;
  lines?: readonly string[];
  width?: number;
  dirty: boolean;
}

interface ChildTranscript {
  child: Child;
  manager: Child["manager"];
  session?: Child["session"];
  revision: number;
  entryCount: number;
  leafId?: string | null;
  lastEntryId?: string;
  branchLength: number;
  groups: TranscriptGroup[];
  pending?: TranscriptGroup;
  nextUserPromptOrdinal: number;
  streamingRenderer: TranscriptRenderer;
  streamingContainer: Container;
  streamingSource?: TranscriptMessage;
  streamingLines?: readonly string[];
  streamingWidth?: number;
  streamingDirty: boolean;
  errorText: Text;
}

interface ViewAnchor {
  segment: number;
  offset: number;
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
  private anchor?: ViewAnchor;
  private pendingScroll = 0;
  private rightFocus = false;
  private input?: { control: Input; childId: string };
  private error = "";
  private leftWidth = 0;
  private pageSize = 1;
  private listSource?: Child[];
  private listPageSize = 0;
  private transcripts = new Map<string, ChildTranscript>();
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
    this.error = singleLine(error instanceof Error ? error.message : String(error));
    this.requestRender();
  }

  private resetView(): void {
    this.scroll = 0;
    this.follow = true;
    this.anchor = undefined;
    this.pendingScroll = 0;
  }

  private scrollBy(lines: number): void {
    if (lines === 0 || (this.follow && lines > 0)) return;
    this.pendingScroll += lines;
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
      this.resetView();
      this.error = "";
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
            this.error = `${singleLine(child.id)} is running`;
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
                this.error = `${singleLine(entry.childId)} is no longer selected`;
                this.requestRender();
                return;
              }
              if (target.run || target.status === "running") {
                this.error = `${singleLine(target.id)} is running`;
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
        if (matchesKey(data, "home")) {
          this.follow = false;
          this.anchor = { segment: 0, offset: 0 };
          this.pendingScroll = 0;
          this.scroll = 0;
        } else {
          this.follow = true;
          this.anchor = undefined;
          this.pendingScroll = 0;
        }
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
      child, manager: child.manager, session: child.session, revision: -1, entryCount: -1,
      leafId: undefined, lastEntryId: undefined, branchLength: 0,
      groups: [], pending: undefined, nextUserPromptOrdinal: 1,
      streamingRenderer: this.newRenderer(), streamingContainer: new Container(),
      streamingSource: undefined, streamingDirty: false, errorText: new Text("", 1, 0),
    };
  }

  private startGroup(cache: ChildTranscript): TranscriptGroup {
    const group: TranscriptGroup = { messages: [], unresolved: new Set(), dirty: true };
    cache.groups.push(group);
    cache.pending = group;
    return group;
  }

  private commitGroup(cache: ChildTranscript): void {
    cache.pending = undefined;
  }

  private pushMessage(cache: ChildTranscript, message: TranscriptMessage): void {
    const role = (message as { role?: unknown }).role;
    if (role === ASSISTANT_ROLE) {
      this.commitGroup(cache);
      const group = this.startGroup(cache);
      group.messages.push(message);
      group.dirty = true;
      const content = (message as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (isToolCallPart(part)) group.unresolved.add(part.id);
        }
      }
      if (group.unresolved.size === 0) this.commitGroup(cache);
      return;
    }
    if (role === TOOL_RESULT_ROLE) {
      const id = (message as { toolCallId?: unknown }).toolCallId;
      let group = cache.pending;
      if (!group || typeof id !== "string" || !group.unresolved.has(id)) {
        this.commitGroup(cache);
        group = this.startGroup(cache);
      }
      group.messages.push(message);
      group.dirty = true;
      if (typeof id === "string") group.unresolved.delete(id);
      if (group.unresolved.size === 0) this.commitGroup(cache);
      return;
    }
    this.commitGroup(cache);
    const group = this.startGroup(cache);
    if (role === USER_ROLE && userPromptText(message).trim()) {
      group.userPromptOrdinal = cache.nextUserPromptOrdinal++;
    }
    group.messages.push(message);
    this.commitGroup(cache);
  }

  private renderGroupLines(cache: ChildTranscript, group: TranscriptGroup, width: number): readonly string[] {
    if (!group.dirty && group.lines && group.width === width) return group.lines;
    group.renderer ??= this.newRenderer();
    group.container ??= new Container();
    group.container.clear();
    group.renderer.render(group.container, group.messages, {
      cwd: cache.child.manager.getCwd(),
      userPromptOrdinal: group.userPromptOrdinal,
      ...sessionTranscriptContext(cache.session),
    });
    const lines = group.container.render(width);
    group.lines = lines;
    group.width = width;
    group.dirty = false;
    return lines;
  }

  private renderStreamingLines(cache: ChildTranscript, child: Child, width: number): readonly string[] {
    if (!child.streaming) {
      if (cache.streamingSource !== undefined || cache.streamingLines !== undefined) {
        cache.streamingSource = undefined;
        cache.streamingRenderer.reset();
        cache.streamingContainer.clear();
        cache.streamingLines = undefined;
        cache.streamingWidth = undefined;
        cache.streamingDirty = false;
      }
      return [];
    }
    if (cache.streamingSource !== child.streaming) {
      cache.streamingRenderer.reset();
      cache.streamingSource = child.streaming;
      cache.streamingDirty = true;
    }
    if (!cache.streamingDirty && cache.streamingLines && cache.streamingWidth === width) return cache.streamingLines;
    cache.streamingContainer.clear();
    cache.streamingRenderer.render(cache.streamingContainer, [child.streaming], {
      cwd: child.manager.getCwd(),
      streaming: child.streaming,
      ...sessionTranscriptContext(cache.session),
    });
    const lines = cache.streamingContainer.render(width);
    cache.streamingLines = lines;
    cache.streamingWidth = width;
    cache.streamingDirty = false;
    return lines;
  }

  private touchTranscript(id: string): void {
    const cache = this.transcripts.get(id);
    if (!cache) return;
    this.transcripts.delete(id);
    this.transcripts.set(id, cache);
    while (this.transcripts.size > MAX_TRANSCRIPT_CACHES) {
      const oldest = this.transcripts.keys().next().value;
      if (oldest === undefined || oldest === id) break;
      this.transcripts.delete(oldest);
    }
  }

  private updateTranscript(child: Child): ChildTranscript {
    let cache = this.transcripts.get(child.id);
    if (!cache || cache.child !== child || cache.manager !== child.manager) {
      cache = this.createTranscript(child);
      this.transcripts.set(child.id, cache);
      this.resetView();
    }
    if (cache.session !== child.session) {
      cache.session = child.session;
      for (const group of cache.groups) group.dirty = true;
      cache.streamingDirty = true;
    }
    const leafId = child.manager.getLeafId();
    if (child.revision !== cache.revision || cache.entryCount === -1 || leafId !== cache.leafId) {
      const entryCount = child.manager.getEntryCount();
      if (entryCount !== cache.entryCount || leafId !== cache.leafId) {
        const branch = child.manager.getBranch();
        const prefixMatches = cache.branchLength === 0
          || (branch.length >= cache.branchLength && branch[cache.branchLength - 1]?.id === cache.lastEntryId);
        if (branch.length < cache.branchLength || !prefixMatches) {
          cache = this.createTranscript(child);
          this.transcripts.set(child.id, cache);
          this.resetView();
        }
        if (branch.length > cache.branchLength) {
          const messages = branchMessages(branch.slice(cache.branchLength));
          cache.branchLength = branch.length;
          for (const message of messages) this.pushMessage(cache, message);
        }
        cache.entryCount = entryCount;
        cache.leafId = leafId;
        cache.lastEntryId = branch.at(-1)?.id;
      }
      cache.revision = child.revision;
      if (child.streaming) {
        if (cache.streamingSource !== child.streaming) {
          cache.streamingRenderer.reset();
          cache.streamingSource = child.streaming;
        }
        cache.streamingDirty = true;
      } else if (cache.streamingSource !== undefined || cache.streamingLines !== undefined) {
        cache.streamingSource = undefined;
        cache.streamingRenderer.reset();
        cache.streamingContainer.clear();
        cache.streamingLines = undefined;
        cache.streamingWidth = undefined;
        cache.streamingDirty = false;
      }
    }
    cache.errorText.setText(sanitizeTerminal(child.error ?? ""));
    this.touchTranscript(child.id);
    return cache;
  }

  private segmentLines(cache: ChildTranscript, child: Child, index: number, width: number): readonly string[] {
    if (index < cache.groups.length) return this.renderGroupLines(cache, cache.groups[index]!, width);
    if (index === cache.groups.length) return this.renderStreamingLines(cache, child, width);
    return cache.errorText.render(width);
  }

  private totalLines(cache: ChildTranscript, child: Child, width: number): number {
    let total = 0;
    for (let segment = 0; segment < cache.groups.length + 2; segment++) {
      total += this.segmentLines(cache, child, segment, width).length;
    }
    return total;
  }

  private normalizeAnchor(cache: ChildTranscript, child: Child, width: number, anchor: ViewAnchor): ViewAnchor | undefined {
    const segments = cache.groups.length + 2;
    if (anchor.segment >= segments) return undefined;
    let segment = Math.max(0, anchor.segment);
    let offset = Math.max(0, anchor.offset);
    while (segment < segments) {
      const lines = this.segmentLines(cache, child, segment, width);
      if (offset < lines.length) return { segment, offset };
      offset = Math.max(0, offset - lines.length);
      segment++;
    }
    return undefined;
  }

  private positionOfAnchor(cache: ChildTranscript, child: Child, width: number, anchor: ViewAnchor): number {
    let position = 0;
    for (let segment = 0; segment < anchor.segment; segment++) {
      position += this.segmentLines(cache, child, segment, width).length;
    }
    return position + anchor.offset;
  }

  private anchorAtLine(cache: ChildTranscript, child: Child, width: number, position: number): ViewAnchor | undefined {
    let remaining = Math.max(0, position);
    for (let segment = 0; segment < cache.groups.length + 2; segment++) {
      const length = this.segmentLines(cache, child, segment, width).length;
      if (remaining < length) return { segment, offset: remaining };
      remaining -= length;
    }
    return undefined;
  }

  private linesFromAnchor(
    cache: ChildTranscript, child: Child, width: number, anchor: ViewAnchor, pageSize: number,
  ): string[] {
    const visible: string[] = [];
    let segment = anchor.segment;
    let offset = anchor.offset;
    while (segment < cache.groups.length + 2 && visible.length < pageSize) {
      const lines = this.segmentLines(cache, child, segment, width);
      if (offset >= lines.length) {
        offset = Math.max(0, offset - lines.length);
        segment++;
        continue;
      }
      const end = Math.min(lines.length, offset + (pageSize - visible.length));
      for (let index = offset; index < end; index++) visible.push(lines[index]!);
      if (end < lines.length) break;
      offset = 0;
      segment++;
    }
    return visible;
  }

  private applyScroll(
    cache: ChildTranscript, child: Child, width: number, pageSize: number, total: number,
  ): void {
    const maximum = Math.max(0, total - pageSize);
    const delta = this.pendingScroll;
    this.pendingScroll = 0;
    if (delta === 0) return;
    if (maximum <= 0) {
      this.anchor = this.follow ? undefined : this.anchorAtLine(cache, child, width, 0);
      this.scroll = 0;
      return;
    }
    if (this.follow) {
      if (delta > 0) {
        this.scroll = maximum;
        return;
      }
      const target = Math.max(0, maximum + delta);
      this.follow = false;
      this.anchor = this.anchorAtLine(cache, child, width, target);
      this.scroll = target;
      return;
    }
    const normalized = this.anchor ? this.normalizeAnchor(cache, child, width, this.anchor) : undefined;
    const position = normalized
      ? Math.min(maximum, this.positionOfAnchor(cache, child, width, normalized))
      : maximum;
    const target = Math.max(0, Math.min(maximum, position + delta));
    if (delta > 0 && target >= maximum) {
      this.follow = true;
      this.anchor = undefined;
      this.scroll = maximum;
      return;
    }
    this.anchor = this.anchorAtLine(cache, child, width, target);
    if (!this.anchor) {
      this.follow = true;
      this.scroll = maximum;
      return;
    }
    this.follow = false;
    this.scroll = target;
  }

  private tailLines(cache: ChildTranscript, child: Child, width: number, pageSize: number): string[] {
    if (pageSize <= 0) return [];
    const chunks: (readonly string[])[] = [];
    let needed = pageSize;
    for (let segment = cache.groups.length + 1; segment >= 0 && needed > 0; segment--) {
      const lines = this.segmentLines(cache, child, segment, width);
      if (lines.length === 0) continue;
      if (lines.length <= needed) {
        chunks.push(lines);
        needed -= lines.length;
      } else {
        chunks.push(lines.slice(lines.length - needed));
        needed = 0;
      }
    }
    const visible: string[] = [];
    for (let index = chunks.length - 1; index >= 0; index--) {
      for (const line of chunks[index]!) visible.push(line);
    }
    return visible;
  }

  private renderViewport(
    cache: ChildTranscript, child: Child, width: number, pageSize: number,
  ): { lines: string[]; total: number; maximum: number } {
    const total = this.totalLines(cache, child, width);
    if (pageSize <= 0) {
      this.pendingScroll = 0;
      this.scroll = 0;
      return { lines: [], total, maximum: 0 };
    }
    const maximum = Math.max(0, total - pageSize);
    this.applyScroll(cache, child, width, pageSize, total);
    if (this.follow) {
      const lines = this.tailLines(cache, child, width, pageSize);
      this.scroll = maximum;
      return { lines, total, maximum };
    }
    const anchor = this.anchor ?? { segment: 0, offset: 0 };
    let normalized = this.normalizeAnchor(cache, child, width, anchor);
    if (!normalized) {
      this.follow = true;
      this.anchor = undefined;
      this.scroll = maximum;
      return { lines: this.tailLines(cache, child, width, pageSize), total, maximum };
    }
    let position = this.positionOfAnchor(cache, child, width, normalized);
    if (position > maximum) {
      position = maximum;
      normalized = this.anchorAtLine(cache, child, width, position);
      if (!normalized) {
        this.follow = true;
        this.anchor = undefined;
        this.scroll = maximum;
        return { lines: this.tailLines(cache, child, width, pageSize), total, maximum };
      }
    }
    this.anchor = normalized;
    this.scroll = position;
    return {
      lines: this.linesFromAnchor(cache, child, width, normalized, pageSize),
      total, maximum,
    };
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
          this.list = new SelectList(this.liveList.map((entry) => ({ value: entry.id, label: singleLine(entry.id) || "…" })), Math.max(1, this.pageSize - 1), {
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
              const name = truncateToWidth(singleLine(live.id), nameWidth, "…", true);
              const personaName = truncateToWidth(singleLine(live.persona.name), personaWidth, "…");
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
              this.selectedId = nextId;
              this.resetView();
              this.error = "";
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
        const identity = truncateToWidth(`${singleLine(child.id)} · ${singleLine(child.persona.name)}`, Math.max(0, rightWidth - visibleWidth(timing) - 7), "…");
        header = frame(["╭", "╮"], [
          [this.leftWidth, label(`subagents · ${children.length}`, !this.rightFocus)],
          [rightWidth, label(identity, this.rightFocus), label(timing)],
        ], "┬");
        // selectlist reserves two columns each for its prefix and trailing padding.
        const left = this.list.render(Math.max(1, this.leftWidth + 2)).map((line) => sliceByColumn(line, 2, Math.max(0, this.leftWidth - 2)));
        const cache = this.updateTranscript(child);
        const textWidth = Math.max(1, rightWidth - 3);
        const view = this.renderViewport(cache, child, textWidth, this.pageSize);
        const maximum = view.maximum;
        const thumbSize = Math.max(1, Math.floor(this.pageSize * this.pageSize / Math.max(1, view.total)));
        const thumbStart = Math.round((this.scroll / Math.max(1, maximum)) * (this.pageSize - thumbSize));
        for (let index = 0; index < this.pageSize; index++) {
          const inThumb = index >= thumbStart && index < thumbStart + thumbSize;
          const scrollbar = maximum ? this.theme.fg(inThumb ? "muted" : "dim", inThumb ? "┃" : "│") : " ";
          const content = view.lines.length
            ? view.lines[index] ?? ""
            : index === Math.floor(this.pageSize / 2) ? this.theme.fg("dim", "no messages") : "";
          const leftCell = ` ${truncateToWidth(left[index] ?? "", Math.max(0, this.leftWidth - 2), "…", true)} `;
          const rightCell = ` ${truncateToWidth(content, textWidth, "…", true)} ${scrollbar}`;
          body.push(frameRow(this.theme, [
            this.leftWidth >= 2 ? leftCell : truncateToWidth(leftCell, this.leftWidth, "…", true),
            rightWidth >= 4 ? rightCell : truncateToWidth(rightCell, rightWidth, "…", true),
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
            [this.leftWidth, label(`resume ${singleLine(childId)}`, true)],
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
            [rightWidth, label(singleLine(this.error) || controls)],
          ], "┴"),
        );
      }
      return lines.length > maxHeight ? lines.slice(lines.length - maxHeight) : lines;
    } catch {
      return width > 0 ? [truncateToWidth("subagents unavailable", width)] : [];
    }
  }

  invalidate(): void {
    for (const target of [this.list, this.input?.control]) {
      try { target?.invalidate(); } catch { /* a malformed entry cannot break invalidation; keep the window usable. */ }
    }
    for (const cache of this.transcripts.values()) {
      for (const group of cache.groups) {
        try { group.container?.invalidate(); } catch { /* a malformed entry cannot break invalidation; keep the window usable. */ }
        group.lines = undefined;
        group.width = undefined;
        group.dirty = true;
      }
      try { cache.streamingContainer.invalidate(); } catch { /* a malformed entry cannot break invalidation; keep the window usable. */ }
      try { cache.errorText.invalidate(); } catch { /* a malformed entry cannot break invalidation; keep the window usable. */ }
      cache.streamingLines = undefined;
      cache.streamingWidth = undefined;
      cache.streamingDirty = true;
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
