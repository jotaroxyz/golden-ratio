import { readFile } from "node:fs/promises";
import {
  AssistantMessageComponent, parseSessionEntries, SessionManager, ToolExecutionComponent, UserMessageComponent,
  type ExtensionContext, type SessionEntry, type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { SidebarProject, SidebarSession } from "./projects.ts";

const PROJECT_CLICK_DELAY = 550;
const clean = (text: string) => stripTerminalSequences(text).replace(/[\r\n\t\u0000-\u001f\u007f\u2028\u2029]/g, " ");
export const directoryLabel = (cwd: string) => cwd.split(/[\\/]+/).filter(Boolean).slice(-2).join("/") || cwd;

export function sectionLine(label: string, width: number): string {
  const prefix = truncateToWidth(`${label} `, width, "");
  return prefix + "─".repeat(Math.max(0, width - visibleWidth(prefix)));
}

export function sidebarContext(ctx: ExtensionContext, cost: number): string {
  const usage = ctx.getContextUsage();
  const percent = usage?.percent;
  const tokens = usage?.tokens;
  const amount = typeof tokens === "number" && Number.isFinite(tokens) ? Math.round(tokens).toLocaleString("en-US") : "?";
  const fraction = typeof percent === "number" && Number.isFinite(percent) ? percent.toFixed(1) : "?";
  return `${fraction}% (${amount}) $${cost.toFixed(3)}`;
}

export function sidebarCost(entries: readonly SessionEntry[]): number {
  let cost = 0;
  for (const entry of entries) {
    const usage = entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage
      : entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult") ? entry.message.usage : undefined;
    const amount = usage?.cost.total;
    if (typeof amount === "number" && Number.isFinite(amount) && amount >= 0) cost += amount;
  }
  return cost;
}

export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}

export interface SidebarData {
  cwd: string;
  elapsed: number;
  working: boolean;
  turns: number;
  model: string;
  thinking: string;
  context: string;
  statuses: string;
  projects: SidebarProject[];
}

export type SidebarAction = { type: "model" | "thinking" }
  | { type: "terminal"; cwd: string }
  | { type: "project"; project: SidebarProject }
  | { type: "session"; session: SidebarSession };
type RowColor = "muted" | "dim" | "success" | "warning" | "error";
interface Row { text: string; bold?: boolean; action?: SidebarAction; color?: RowColor; prefix?: { text: string; color: RowColor } }
interface Target { row: number; start: number; end: number; action: SidebarAction }

export class PiutifySidebar implements Component {
  private hasFocus = false;
  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) { this.hasFocus = value; this.invalidate(); }
  readonly capturesViewportInput = true;
  private data?: SidebarData;
  private cache?: { width: number; height: number; theme: Theme; lines: readonly string[] };
  private targets: Target[] = [];
  private selected = 0;
  private scroll = 0;
  private projectHeight = 1;
  private frame = 0;
  private projectClick?: NodeJS.Timeout;

  constructor(
    private theme: () => Theme, private height: () => number, private requestRender: () => void,
    private act: (action: SidebarAction) => void, private unfocus: () => void,
  ) {}

  update(data: SidebarData | undefined): void {
    if (data?.working !== this.data?.working) this.frame = 0;
    if (!data) { this.cancelProjectClick(); this.targets = []; }
    this.data = data;
    this.invalidate();
  }
  invalidate(): void { this.cache = undefined; }

  animate(): void {
    if (!this.data?.working) return;
    this.frame++;
    this.invalidate();
    this.requestRender();
  }

  private cancelProjectClick(): void {
    clearTimeout(this.projectClick);
    this.projectClick = undefined;
  }

  handleInput(data: string): void {
    this.cancelProjectClick();
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.unfocus(); return; }
    if (matchesKey(data, "shift+enter")) {
      const action = this.targets[this.selected]?.action;
      if (action?.type === "project") this.act({ type: "terminal", cwd: action.project.cwd });
    } else if (matchesKey(data, "enter")) {
      const target = this.targets[this.selected];
      if (target) this.act(target.action);
    } else if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) this.selected--;
    else if (matchesKey(data, "down") || matchesKey(data, "tab")) this.selected++;
    else if (matchesKey(data, "pageUp")) this.scroll = Math.max(0, this.scroll - this.projectHeight);
    else if (matchesKey(data, "pageDown")) this.scroll += this.projectHeight;
    this.selected = Math.max(0, Math.min(this.targets.length - 1, this.selected));
    this.invalidate();
    this.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type === "wheel") {
      this.cancelProjectClick();
      this.scroll = Math.max(0, this.scroll + (event.wheelDelta ?? 0));
      this.invalidate();
      return { handled: true };
    }
    if ((event.type !== "click" && event.type !== "press") || event.button !== "left") return undefined;
    const index = this.targets.findIndex((target) => target.row === event.y && event.x >= target.start && event.x < target.end);
    const target = this.targets[index];
    if (!target) return undefined;
    this.cancelProjectClick();
    if (event.type === "press") return { handled: true };
    this.selected = index;
    this.invalidate();
    const action = target.action;
    if (action.type === "project") {
      if (event.clickCount === 2) this.act({ type: "terminal", cwd: action.project.cwd });
      else if ((event.clickCount ?? 1) === 1) {
        // let pi's double-click window finish before opening a preview.
        this.projectClick = setTimeout(() => {
          this.projectClick = undefined;
          this.act(action);
        }, PROJECT_CLICK_DELAY);
        this.projectClick.unref();
      }
    } else this.act(action);
    return { handled: true };
  }

  render(width: number): readonly string[] {
    if (!this.data || width <= 0) return [];
    const theme = this.theme();
    const height = Math.max(1, this.height());
    if (this.cache?.width === width && this.cache.height === height && this.cache.theme === theme) return this.cache.lines;
    const data = this.data;
    const inner = Math.max(0, width - 1);
    const path = truncateToWidth(directoryLabel(clean(data.cwd)), inner, "…");
    const turns = truncateToWidth(`${data.turns} ${data.turns === 1 ? "turn" : "turns"}`, inner, "…");
    const time = truncateToWidth(duration(data.elapsed), Math.max(0, inner - visibleWidth(turns) - 1), "…");
    const rows: Row[] = [
      { text: " ".repeat(Math.max(0, Math.floor((inner - visibleWidth(path)) / 2))) + path, bold: true },
      { text: time + " ".repeat(Math.max(0, inner - visibleWidth(time) - visibleWidth(turns))) + turns, color: "dim" },
      { text: "" },
      { text: data.model, prefix: { text: "◇ ", color: "dim" }, action: { type: "model" } },
      { text: `  ${data.context}`, color: "dim" },
    ];
    if (data.statuses) rows.push({ text: "" }, { text: sectionLine("status", inner), bold: true, color: "dim" }, { text: data.statuses, color: "dim" });
    rows.push({ text: "" }, { text: sectionLine("projects", inner), bold: true, color: "dim" });
    const projects: Row[] = [];
    const projectName = (cwd: string) => clean(cwd).split(/[\\/]+/).filter(Boolean).at(-1) || clean(cwd);
    const names = new Map<string, number>();
    for (const project of data.projects) {
      const name = projectName(project.cwd);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const project of data.projects) {
      const name = projectName(project.cwd);
      projects.push({ text: names.get(name) === 1 ? name : directoryLabel(clean(project.cwd)), action: { type: "project", project } });
      for (const session of project.sessions) {
        const icon = session.state === "running" ? "●" : session.state === "done" ? "✓" : "×";
        projects.push({
          text: clean(session.name), action: { type: "session", session }, color: "muted",
          prefix: { text: `  ${icon} `, color: session.state === "running" ? "warning" : session.state === "done" ? "success" : "error" },
        });
      }
    }
    this.projectHeight = Math.max(1, height - rows.length - 1);
    this.scroll = Math.min(this.scroll, Math.max(0, projects.length - this.projectHeight));
    rows.push(...projects.slice(this.scroll, this.scroll + this.projectHeight));
    rows.length = Math.min(rows.length, height - 1);
    while (rows.length < height - 1) rows.push({ text: "" });
    const markerWidth = Math.min(3, inner);
    const travel = inner - markerWidth;
    const phase = this.frame % Math.max(1, 2 * travel);
    const offset = Math.min(phase, 2 * travel - phase);
    rows.push({ text: data.working ? " ".repeat(offset) + "=".repeat(markerWidth) : "", color: "dim" });
    this.targets = [];
    const addTarget = (row: number, start: number, end: number, action: SidebarAction) => {
      this.targets.push({ row, start: start + 1, end: end + 1, action });
      return this.focused && this.targets.length - 1 === this.selected;
    };
    const lines = rows.slice(0, height).map((row, index) => {
      const prefix = row.prefix ? truncateToWidth(row.prefix.text, inner, "") : "";
      const marker = row.prefix ? theme.fg(row.prefix.color, prefix) : "";
      let text = truncateToWidth(clean(row.text), Math.max(0, inner - visibleWidth(prefix)), "…");
      if (row.bold) text = theme.bold(text);
      if (row.color) text = theme.fg(row.color, text);
      text = marker + text;
      if (row.action?.type === "model") {
        const thinking = truncateToWidth(clean(data.thinking), inner, "…");
        const remaining = Math.max(0, inner - visibleWidth(prefix) - visibleWidth(thinking) - 2);
        const model = marker + truncateToWidth(clean(data.model), remaining, "…");
        const gap = Math.max(0, inner - visibleWidth(model) - visibleWidth(thinking));
        const split = inner - visibleWidth(thinking);
        text = (addTarget(index, 0, split, { type: "model" }) ? theme.bg("selectedBg", model) : model) + " ".repeat(gap);
        text += addTarget(index, split, inner, { type: "thinking" }) ? theme.bg("selectedBg", thinking) : theme.fg("dim", thinking);
      } else if (row.action && addTarget(index, 0, inner, row.action)) text = theme.bg("selectedBg", text);
      return truncateToWidth(" " + text, width, "");
    });
    this.cache = { width, height, theme, lines };
    return lines;
  }
}

export async function viewSidebarSession(ctx: ExtensionContext, file: string, viewed: () => void): Promise<void> {
  const entries = parseSessionEntries(await readFile(file, "utf8"));
  const header = entries.find((entry) => entry.type === "session");
  if (!header) throw new Error("invalid session file");
  const manager = SessionManager.inMemory(header.cwd, undefined, entries);
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const content = new Container();
    const tools = new Map<string, ToolExecutionComponent>();
    for (const entry of manager.getBranch()) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "user") {
        const text = typeof message.content === "string" ? message.content
          : message.content.map((part) => part.type === "text" ? part.text : "[image]").join("\n");
        content.addChild(new UserMessageComponent(text));
      } else if (message.role === "assistant") {
        content.addChild(new AssistantMessageComponent(message, true));
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const tool = new ToolExecutionComponent(part.name, part.id, part.arguments, { showImages: false }, undefined, tui, manager.getCwd());
          tool.setArgsComplete();
          tools.set(part.id, tool);
          content.addChild(tool);
        }
      } else if (message.role === "toolResult") tools.get(message.toolCallId)?.updateResult(message);
    }
    let scroll = Number.MAX_SAFE_INTEGER;
    let height = 1;
    let acknowledged = false;
    return {
      invalidate() { content.invalidate(); },
      render(width) {
        height = Math.max(1, Math.floor(tui.terminal.rows * 0.85) - 1);
        const lines = content.render(width);
        scroll = Math.min(scroll, Math.max(0, lines.length - height));
        if (!acknowledged) { acknowledged = true; viewed(); }
        return [theme.fg("muted", sectionLine(clean(manager.getSessionName() ?? directoryLabel(manager.getCwd())), width)), ...lines.slice(scroll, scroll + height)];
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) { done(); return; }
        if (matchesKey(data, "up")) scroll = Math.max(0, scroll - 1);
        else if (matchesKey(data, "down")) scroll++;
        else if (matchesKey(data, "pageUp")) scroll = Math.max(0, scroll - height);
        else if (matchesKey(data, "pageDown")) scroll += height;
        else if (matchesKey(data, "home")) scroll = 0;
        else if (matchesKey(data, "end")) scroll = Number.MAX_SAFE_INTEGER;
        tui.requestRender();
      },
      handleMouse(event) {
        if (event.type === "wheel") {
          scroll = Math.max(0, scroll + (event.wheelDelta ?? 0));
          return { handled: true };
        }
        if (event.y < 1) return undefined;
        return content.handleMouse({ ...event, y: event.y - 1 + scroll, height: content.render(event.width).length });
      },
    };
  }, { overlay: true, overlayOptions: { width: "86%", maxHeight: "90%" } });
}
