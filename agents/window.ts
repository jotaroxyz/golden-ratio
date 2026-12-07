import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, UserMessageComponent, ToolExecutionComponent, getMarkdownTheme,
  type ExtensionCommandContext, type KeybindingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container, Input, SelectList, Text, matchesKey, sliceByColumn, truncateToWidth, visibleWidth,
  type Component, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { type Child, elapsedTime, Subagents } from "./subagents.ts";
import { borderText } from "./border.ts";

function cached<K, C extends Component>(cache: Map<K, C>, key: K, create: () => C): C {
  const component = cache.get(key) ?? create();
  cache.set(key, component);
  return component;
}

class Transcript {
  readonly content = new Container();
  private child?: Child;
  private revision = -1;
  private users = new Map<number, UserMessageComponent>();
  private assistants = new Map<number, AssistantMessageComponent>();
  private tools = new Map<string, ToolExecutionComponent>();

  constructor(private tui: TUI, private hideThinking: boolean) {}

  update(child: Child | undefined): void {
    if (child === this.child && child?.revision === this.revision) return;
    if (child !== this.child) {
      for (const cache of [this.users, this.assistants, this.tools]) cache.clear();
    }
    this.child = child;
    this.revision = child?.revision ?? -1;
    this.content.clear();
    if (!child) { this.content.addChild(new Text("no subagents", 0, 0)); return; }
    const messages = child.manager.getBranch().flatMap((entry): AgentMessage[] => {
      if (entry.type === "message") return [entry.message];
      if (entry.type === "compaction") return [{ role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore, timestamp: Date.parse(entry.timestamp) }];
      return [];
    });
    if (child.streaming) messages.push(child.streaming);
    for (const [index, message] of messages.entries()) {
      if (message.role === "user") {
        this.content.addChild(cached(this.users, index, () => {
          const text = typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "[image]").join("\n");
          return new UserMessageComponent(text, getMarkdownTheme(), 1);
        }));
      } else if (message.role === "assistant") {
        const component = cached(this.assistants, index, () => new AssistantMessageComponent(undefined, this.hideThinking, getMarkdownTheme(), undefined, 1));
        component.updateContent(message, message === child.streaming);
        this.content.addChild(component);
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const tool = cached(this.tools, part.id, () => new ToolExecutionComponent(part.name, part.id, part.arguments, { showImages: false, outputPad: 1 }, child.session?.getToolDefinition(part.name), this.tui, child.manager.getCwd()));
          tool.updateArgs(part.arguments);
          if (message !== child.streaming) tool.setArgsComplete();
          this.content.addChild(tool);
        }
      } else if (message.role === "toolResult") {
        this.tools.get(message.toolCallId)?.updateResult(message);
      } else if (message.role === "compactionSummary") {
        this.content.addChild(new Text(`compacted\n${message.summary}`, 1, 0));
      }
    }
    if (child.error) this.content.addChild(new Text(child.error, 1, 0));
  }

  invalidate(): void { this.content.invalidate(); }
}

const STATUS: Record<Child["status"], string> = {
  idle: "○", running: "●", done: "✓", paused: "Ⅱ", interrupted: "!", error: "×",
};

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
  return `${Math.floor(seconds / 3600)}h${Math.floor(seconds % 3600 / 60) ? ` ${Math.floor(seconds % 3600 / 60)}m` : ""}`;
}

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
    this.unsubscribe = agents.subscribe(() => tui.requestRender());
    this.timer = setInterval(() => { if (agents.list().length) tui.requestRender(); }, 1000);
    this.timer.unref();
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
        const icon = this.theme.fg(child.status === "done" ? "success" : child.status === "error" ? "error" : "muted", STATUS[child.status]);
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
      void this.agents.resume(child, text).catch((error) => { this.error = String(error); this.tui.requestRender(); });
    };
    control.onEscape = () => { this.input = undefined; };
  }

  private scrollBy(lines: number): void {
    this.scroll = Math.max(0, this.scroll + lines);
    this.follow = false;
  }

  handleInput(data: string): void {
    if (this.input) this.input.control.handleInput(data);
    else if (this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) this.done();
    else if (matchesKey(data, "r")) this.beginResume();
    else if (matchesKey(data, "i") && this.selected) {
      void this.agents.interrupt(this.selected).catch((error) => { this.error = String(error); this.tui.requestRender(); });
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) this.rightFocus = !this.rightFocus;
    else if (matchesKey(data, "pageUp")) this.scrollBy(-this.pageSize);
    else if (matchesKey(data, "pageDown")) this.scrollBy(this.pageSize);
    else if (matchesKey(data, "home")) { this.scroll = 0; this.follow = false; }
    else if (matchesKey(data, "end")) this.follow = true;
    else if (this.rightFocus) {
      if (this.keys.matches(data, "tui.select.up")) this.scrollBy(-1);
      else if (this.keys.matches(data, "tui.select.down")) this.scrollBy(1);
      else if (matchesKey(data, "left")) this.rightFocus = false;
    } else this.list?.handleInput(data);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.x > 0 && event.x <= this.leftWidth) {
      if (event.type !== "wheel" && (event.y < 1 || event.y >= this.pageSize + 1)) return undefined;
      this.rightFocus = false;
      const result = this.list?.handleMouse({ ...event, x: event.x - 2, y: event.y - 1, width: Math.max(1, this.leftWidth - 2), height: this.pageSize });
      if (result?.handled) this.tui.requestRender();
      return result;
    }
    if (event.type === "wheel") {
      this.scrollBy(event.wheelDelta ?? 0);
      this.tui.requestRender();
      return { handled: true };
    }
    if (event.type === "press" && event.button === "left") {
      this.rightFocus = true;
      this.tui.requestRender();
      return { handled: true };
    }
    return undefined;
  }

  render(width: number): string[] {
    if (width < 8) return [truncateToWidth("subagents", width)];
    const children = this.agents.list();
    const height = Math.max(8, Math.floor(this.tui.terminal.rows * 0.84));
    this.pageSize = Math.max(1, height - (this.input ? 4 : 2));
    const inner = width - 2;
    this.leftWidth = Math.min(42, Math.max(14, Math.floor(inner * 0.32)), Math.max(1, inner - 12));
    const rightWidth = Math.max(1, inner - this.leftWidth - 1);
    const fit = (text: string, columns: number) => truncateToWidth(text, columns, "…", true);
    const border = (text: string) => this.theme.fg("dim", text);
    const full = (text = "") => border("│") + fit(text, inner) + border("│");
    const columns = (left = "", right = "") => border("│") + fit(left, this.leftWidth) + border("│") + fit(right, rightWidth) + border("│");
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
    const elapsed = !child || (child.startedAt === undefined && child.elapsedMs === undefined) ? "—" : duration(elapsedTime(child, time));
    const activity = child ? `last tool: ${child.lastToolAt === undefined ? "—" : `${duration(time - child.lastToolAt)} ago`}` : "";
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
      const scrollbar = maximum ? this.theme.fg(index >= thumbStart && index < thumbStart + thumbSize ? "muted" : "dim", index >= thumbStart && index < thumbStart + thumbSize ? "┃" : "│") : " ";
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
      const controls = rightWidth >= 60 ? "pgup/pgdn scroll · r resume · i interrupt · esc close" : rightWidth >= 44 ? "r resume · i interrupt · esc close" : rightWidth >= 32 ? "r resume · i stop · esc close" : "r · i · esc";
      lines.push(border("╰") + borderText(this.theme, this.leftWidth, label(navigation))
        + border("┴") + borderText(this.theme, rightWidth, label(this.error || controls)) + border("╯"));
    }
    return lines;
  }

  invalidate(): void { this.list?.invalidate(); this.transcript.invalidate(); this.input?.control.invalidate(); }
  dispose(): void { clearInterval(this.timer); this.unsubscribe(); }
}

export async function showSubagents(agents: Subagents, ctx: ExtensionCommandContext, hideThinking: boolean): Promise<void> {
  if (ctx.mode !== "tui") { ctx.ui.notify("/subagents requires interactive mode", "error"); return; }
  await ctx.ui.custom<void>((tui, theme, keys, done) => new SubagentsWindow(agents, tui, theme, keys, done, hideThinking), {
    overlay: true, overlayOptions: { anchor: "center", width: "94%", maxHeight: "90%" },
  });
}
