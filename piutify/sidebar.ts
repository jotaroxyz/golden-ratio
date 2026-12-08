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
interface Target { key: string; row: number; start: number; end: number; action: SidebarAction }
interface SidebarLayout {
  width: number;
  height: number;
  theme: Theme;
  projectHeight: number;
  maxScroll: number;
  targets: readonly Target[];
  lines: readonly string[];
}

function actionKey(action: SidebarAction): string {
  switch (action.type) {
    case "model": return "model";
    case "thinking": return "thinking";
    case "project": return `project:${action.project.cwd}`;
    case "session": return `session:${action.session.id}`;
    case "terminal": return `terminal:${action.cwd}`;
  }
}

export class PiutifySidebar implements Component {
  private hasFocus = false;
  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) { this.hasFocus = value; this.invalidate(); }
  readonly capturesViewportInput = true;
  private data?: SidebarData;
  private layout?: SidebarLayout;
  private lastWidth = 0;
  private selectedKey?: string;
  private scroll = 0;
  private frame = 0;
  private projectClick?: NodeJS.Timeout;

  constructor(
    private theme: () => Theme, private height: () => number, private requestRender: () => void,
    private act: (action: SidebarAction) => void, private unfocus: () => void,
  ) {}

  update(data: SidebarData | undefined): void {
    if (data?.working !== this.data?.working) this.frame = 0;
    if (!data) {
      this.cancelProjectClick();
      this.selectedKey = undefined;
      this.scroll = 0;
    }
    this.data = data;
    this.invalidate();
  }
  invalidate(): void { this.layout = undefined; }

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

  private currentLayout(width: number): SidebarLayout | undefined {
    this.lastWidth = width;
    const data = this.data;
    if (!data || width <= 0) return undefined;
    const height = Math.max(1, this.height());
    const theme = this.theme();
    if (this.layout?.width === width && this.layout.height === height && this.layout.theme === theme) return this.layout;
    return this.layout = this.buildLayout(width, height, theme, data);
  }

  private buildLayout(width: number, height: number, theme: Theme, data: SidebarData): SidebarLayout {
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
    const projectHeight = Math.max(1, height - rows.length - 1);
    const maxScroll = Math.max(0, projects.length - projectHeight);
    this.scroll = Math.min(this.scroll, maxScroll);
    rows.push(...projects.slice(this.scroll, this.scroll + projectHeight));
    rows.length = Math.min(rows.length, height - 1);
    while (rows.length < height - 1) rows.push({ text: "" });
    const markerWidth = Math.min(3, inner);
    const travel = inner - markerWidth;
    const phase = this.frame % Math.max(1, 2 * travel);
    const offset = Math.min(phase, 2 * travel - phase);
    rows.push({ text: data.working ? " ".repeat(offset) + "=".repeat(markerWidth) : "", color: "dim" });

    const visibleRows = rows.slice(0, height);
    const targets: Target[] = [];
    const thinking = truncateToWidth(clean(data.thinking), inner, "…");
    const addTarget = (row: number, start: number, end: number, action: SidebarAction) => {
      targets.push({ key: actionKey(action), row, start: start + 1, end: end + 1, action });
    };
    for (const [index, row] of visibleRows.entries()) {
      if (row.action?.type === "model") {
        const split = inner - visibleWidth(thinking);
        addTarget(index, 0, split, { type: "model" });
        addTarget(index, split, inner, { type: "thinking" });
      } else if (row.action) addTarget(index, 0, inner, row.action);
    }
    if (!targets.some((target) => target.key === this.selectedKey)) this.selectedKey = targets[0]?.key;

    const lines = visibleRows.map((row) => {
      const prefix = row.prefix ? truncateToWidth(row.prefix.text, inner, "") : "";
      const marker = row.prefix ? theme.fg(row.prefix.color, prefix) : "";
      let text = truncateToWidth(clean(row.text), Math.max(0, inner - visibleWidth(prefix)), "…");
      if (row.bold) text = theme.bold(text);
      if (row.color) text = theme.fg(row.color, text);
      text = marker + text;
      if (row.action?.type === "model") {
        const remaining = Math.max(0, inner - visibleWidth(prefix) - visibleWidth(thinking) - 2);
        const model = marker + truncateToWidth(clean(data.model), remaining, "…");
        const gap = Math.max(0, inner - visibleWidth(model) - visibleWidth(thinking));
        text = (this.focused && this.selectedKey === "model" ? theme.bg("selectedBg", model) : model) + " ".repeat(gap);
        text += this.focused && this.selectedKey === "thinking" ? theme.bg("selectedBg", thinking) : theme.fg("dim", thinking);
      } else if (row.action && this.focused && actionKey(row.action) === this.selectedKey) text = theme.bg("selectedBg", text);
      return truncateToWidth(" " + text, width, "");
    });
    return { width, height, theme, projectHeight, maxScroll, targets, lines };
  }

  handleInput(data: string): void {
    this.cancelProjectClick();
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.unfocus(); return; }
    const layout = this.currentLayout(this.lastWidth);
    if (!layout) return;
    const action = layout.targets.find((target) => target.key === this.selectedKey)?.action;
    if (matchesKey(data, "shift+enter")) {
      if (action?.type === "project") this.act({ type: "terminal", cwd: action.project.cwd });
    } else if (matchesKey(data, "enter")) {
      if (action) this.act(action);
    } else if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
      const index = layout.targets.findIndex((target) => target.key === this.selectedKey);
      this.selectedKey = layout.targets[Math.max(0, index - 1)]?.key;
    } else if (matchesKey(data, "down") || matchesKey(data, "tab")) {
      const index = layout.targets.findIndex((target) => target.key === this.selectedKey);
      this.selectedKey = layout.targets[Math.min(layout.targets.length - 1, index + 1)]?.key;
    } else if (matchesKey(data, "pageUp")) {
      this.scroll = Math.max(0, this.scroll - layout.projectHeight);
    } else if (matchesKey(data, "pageDown")) {
      this.scroll = Math.min(layout.maxScroll, this.scroll + layout.projectHeight);
    }
    this.invalidate();
    this.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    const layout = this.currentLayout(event.width);
    if (!layout) return undefined;
    if (event.type === "wheel") {
      this.cancelProjectClick();
      this.scroll = Math.min(layout.maxScroll, Math.max(0, this.scroll + (event.wheelDelta ?? 0)));
      this.invalidate();
      return { handled: true };
    }
    if ((event.type !== "click" && event.type !== "press") || event.button !== "left") return undefined;
    const target = layout.targets.find((candidate) => candidate.row === event.y && event.x >= candidate.start && event.x < candidate.end);
    if (!target) return undefined;
    this.cancelProjectClick();
    if (event.type === "press") return { handled: true };
    this.selectedKey = target.key;
    this.invalidate();
    const action = target.action;
    if (action.type === "project") {
      if (event.clickCount === 2) this.act({ type: "terminal", cwd: action.project.cwd });
      else if ((event.clickCount ?? 1) === 1) {
        // let pi's double-click window finish before opening a preview.
        const { cwd } = action.project;
        this.projectClick = setTimeout(() => {
          this.projectClick = undefined;
          const project = this.data?.projects.find((project) => project.cwd === cwd);
          if (project) this.act({ type: "project", project });
        }, PROJECT_CLICK_DELAY);
        this.projectClick.unref();
      }
    } else this.act(action);
    return { handled: true };
  }

  render(width: number): readonly string[] {
    return this.currentLayout(width)?.lines ?? [];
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
