import {readFile} from "node:fs/promises";
import {parseSessionEntries, SessionManager, type ExtensionContext, type SessionEntry, type Theme} from "@earendil-works/pi-coding-agent";
import {Container, matchesKey, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent} from "@earendil-works/pi-tui";
import {formatCost, formatDuration} from "../format.ts";
import {projectLabel} from "../paths.ts";
import {firstSessionHeader, transcriptTotals} from "../session.ts";
import {sectionLine} from "../tui/chrome.ts";
import {terminalLine as clean} from "../tui/text.ts";
import {branchMessages, TranscriptRenderer} from "../tui/transcript.ts";
import type { SidebarProject, SidebarSession } from "./projects.ts";
import { bestEffort, rescue, themeKey } from "./support.ts";
import { withUserPromptIterations } from "./user.ts";

const PROJECT_CLICK_DELAY = 550;
const SESSION_MARKS: Record<SidebarSession["state"], [string, RowColor]> = { running: ["●", "warning"], done: ["✓", "success"], failed: ["×", "error"] };
const sessionNames = new WeakMap<SidebarSession, { name: string; text: string }>();
const sessionName = (session: SidebarSession): string => {
  const raw = `${session.child ? "↳ " : ""}${session.name}`;
  const cached = sessionNames.get(session);
  if (cached?.name === raw) return cached.text;
  const text = clean(raw);
  sessionNames.set(session, { name: raw, text });
  return text;
};

export const directoryLabel = (cwd: string) => cwd.split(/[\\/]+/).filter(Boolean).slice(-2).join("/") || cwd;
export const sidebarCost = (entries: readonly SessionEntry[]): number => transcriptTotals(entries).cost;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const formatted = (value: number): string => Math.round(value).toLocaleString("en-US");

const markerText = (inner: number, frame: number, working: boolean): string => {
  if (!working) return "";
  const markerWidth = Math.min(3, inner);
  const travel = inner - markerWidth;
  const phase = frame % Math.max(1, 2 * travel);
  const offset = Math.min(phase, 2 * travel - phase);
  return " ".repeat(offset) + "=".repeat(markerWidth);
};

function contextUsage(ctx: ExtensionContext): [tokens: string, percent: string, limit: string] {
  const usage = ctx.getContextUsage();
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
  return [
    finite(usage?.tokens) ? formatted(usage.tokens) : "?",
    finite(usage?.percent) ? usage.percent.toFixed(1) : "?",
    finite(contextWindow) && contextWindow > 0 ? formatted(contextWindow) : "",
  ];
}

export function contextLabel(ctx: ExtensionContext): string {
  const [tokens, , limit] = contextUsage(ctx);
  return limit ? `${tokens}/${limit} ctx` : tokens === "?" ? "" : `${tokens} ctx`;
}

export function sidebarContext(ctx: ExtensionContext, cost: number): string {
  const [tokens, percent] = contextUsage(ctx);
  return `${percent}% (${tokens}) ${formatCost(cost)}`;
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

export type SidebarAction = { type: "model" } | { type: "thinking" }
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
  themeKey: unknown;
  projectHeight: number;
  maxScroll: number;
  targets: Target[];
  lines: readonly string[];
}

const actionKey = (action: SidebarAction): string =>
  action.type === "project" ? `project:${action.project.cwd}`
    : action.type === "session" ? `session:${action.session.id}`
      : action.type === "terminal" ? `terminal:${action.cwd}`
        : action.type;

export class PiutifySidebar implements Component {
  readonly capturesViewportInput = true;
  private hasFocus = false;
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

  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) {
    if (!value) this.cancelProjectClick();
    this.hasFocus = value;
    this.invalidate();
  }

  readonly update = (data: SidebarData | undefined): void => {
    if (data?.working !== this.data?.working) this.frame = 0;
    if (!data) {
      this.cancelProjectClick();
      Object.assign(this, { selectedKey: undefined, scroll: 0 });
    }
    Object.assign(this, { data, layout: undefined });
  };

  readonly invalidate = (): void => { this.layout = undefined; };

  readonly animate = (): void => bestEffort(() => {
    if (!this.data?.working) return;
    this.frame++;
    const layout = this.currentLayout(this.lastWidth);
    if (layout?.lines.length) {
      const inner = Math.max(0, layout.width - 1);
      const marker = truncateToWidth(" " + layout.theme.fg("dim", markerText(inner, this.frame, true)), layout.width, "");
      this.layout = { ...layout, lines: [...layout.lines.slice(0, -1), marker] };
    }
    this.requestRender();
  }); // a stopped renderer cannot crash animation.

  private readonly cancelProjectClick = (): void => {
    clearTimeout(this.projectClick);
    this.projectClick = undefined;
  };

  private readonly currentLayout = (width: number): SidebarLayout | undefined => {
    if (!Number.isFinite(width)) return undefined;
    width = Math.max(0, Math.floor(width));
    this.lastWidth = width;
    const data = this.data;
    if (!data || width <= 0) return undefined;
    const height = Number.isFinite(this.height()) ? Math.max(1, Math.floor(this.height())) : 1;
    const theme = this.theme();
    const key = themeKey(theme);
    if (this.layout?.width === width && this.layout.height === height && this.layout.themeKey === key) return this.layout;
    return (this.layout = this.buildLayout(width, height, theme, data));
  };

  private readonly buildLayout = (width: number, height: number, theme: Theme, data: SidebarData): SidebarLayout => {
    const inner = Math.max(0, width - 1);
    const path = truncateToWidth(directoryLabel(clean(data.cwd)), inner, "…");
    const turns = truncateToWidth(`${data.turns} ${data.turns === 1 ? "turn" : "turns"}`, inner, "…");
    const time = truncateToWidth(formatDuration(data.elapsed), Math.max(0, inner - visibleWidth(turns) - 1), "…");
    const rows: Row[] = [
      { text: " ".repeat(Math.max(0, Math.floor((inner - visibleWidth(path)) / 2))) + path, bold: true },
      { text: time + " ".repeat(Math.max(0, inner - visibleWidth(time) - visibleWidth(turns))) + turns, color: "dim" },
      { text: "" },
      { text: data.model, prefix: { text: "◇ ", color: "dim" }, action: { type: "model" } },
      { text: `  ${data.context}`, color: "dim" },
      ...(data.statuses ? [
        { text: "" },
        { text: sectionLine("status", inner), bold: true, color: "dim" },
        { text: data.statuses, color: "dim" },
      ] as Row[] : []),
      { text: "" },
      { text: sectionLine("projects", inner), bold: true, color: "dim" },
    ];
    const labelled = data.projects.map((project) => {
      const cwd = clean(project.cwd);
      return { project, cwd, label: projectLabel(cwd) };
    });
    const names = new Map<string, number>();
    for (const { label } of labelled) names.set(label, (names.get(label) ?? 0) + 1);
    const projects: Row[] = [];
    for (const { project, cwd, label } of labelled) {
      projects.push({
        text: names.get(label) === 1 ? label : directoryLabel(cwd),
        action: { type: "project", project },
      });
      projects.push(...project.sessions.map((session): Row => ({
        text: sessionName(session),
        action: { type: "session", session },
        color: "muted",
        prefix: { text: `  ${SESSION_MARKS[session.state][0]} `, color: SESSION_MARKS[session.state][1] },
      })));
    }
    const projectHeight = Math.max(1, height - rows.length - 1);
    const maxScroll = Math.max(0, projects.length - projectHeight);
    this.scroll = Math.min(this.scroll, maxScroll);
    const visibleRows = [...rows, ...projects.slice(this.scroll, this.scroll + projectHeight)].slice(0, height - 1);
    while (visibleRows.length < height - 1) visibleRows.push({ text: "" });
    visibleRows.push({ text: markerText(inner, this.frame, data.working), color: "dim" });
    const thinking = truncateToWidth(clean(data.thinking), inner, "…");
    const targets = visibleRows.flatMap((row, rowIndex): Target[] => {
      if (row.action?.type === "model") {
        const split = inner - visibleWidth(thinking);
        return [
          { key: "model", row: rowIndex, start: 1, end: split + 1, action: { type: "model" } },
          { key: "thinking", row: rowIndex, start: split + 1, end: inner + 1, action: { type: "thinking" } },
        ];
      }
      return row.action ? [{ key: actionKey(row.action), row: rowIndex, start: 1, end: inner + 1, action: row.action }] : [];
    });
    if (!targets.some((target) => target.key === this.selectedKey)) this.selectedKey = targets[0]?.key;
    const lines = visibleRows.map((row) => {
      const prefix = row.prefix ? truncateToWidth(row.prefix.text, inner, "") : "";
      const marker = row.prefix ? theme.fg(row.prefix.color, prefix) : "";
      const base = truncateToWidth(clean(row.text), Math.max(0, inner - visibleWidth(prefix)), "…");
      const styled = row.color ? theme.fg(row.color, row.bold ? theme.bold(base) : base) : row.bold ? theme.bold(base) : base;
      let text = marker + styled;
      if (row.action?.type === "model") {
        const model = marker + truncateToWidth(clean(data.model), Math.max(0, inner - visibleWidth(prefix) - visibleWidth(thinking) - 2), "…");
        text = (this.focused && this.selectedKey === "model" ? theme.bg("selectedBg", model) : model)
          + " ".repeat(Math.max(0, inner - visibleWidth(model) - visibleWidth(thinking)))
          + (this.focused && this.selectedKey === "thinking" ? theme.bg("selectedBg", thinking) : theme.fg("dim", thinking));
      } else if (row.action && this.focused && actionKey(row.action) === this.selectedKey) text = theme.bg("selectedBg", text);
      return truncateToWidth(" " + text, width, "");
    });
    return { width, height, theme, themeKey: themeKey(theme), projectHeight, maxScroll, targets, lines };
  };

  private readonly moveSelection = (layout: SidebarLayout, index: number, delta: number): void => {
    this.selectedKey = layout.targets[Math.max(0, Math.min(layout.targets.length - 1, index + delta))]?.key;
  };

  readonly handleInput = (data: string): void => rescue(() => {
    this.cancelProjectClick();
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return this.unfocus();
    const layout = this.currentLayout(this.lastWidth);
    if (!layout) return undefined;
    const index = layout.targets.findIndex((target) => target.key === this.selectedKey);
    const action = layout.targets[index]?.action;
    if (matchesKey(data, "shift+enter") && action?.type === "project") this.act({ type: "terminal", cwd: action.project.cwd });
    else if (matchesKey(data, "enter") && action) this.act(action);
    else if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) this.moveSelection(layout, index, -1);
    else if (matchesKey(data, "down") || matchesKey(data, "tab")) this.moveSelection(layout, index, 1);
    else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      this.scroll = matchesKey(data, "pageUp") ? Math.max(0, this.scroll - layout.projectHeight) : Math.min(layout.maxScroll, this.scroll + layout.projectHeight);
    }
    this.invalidate();
    this.requestRender();
  }, () => undefined); // input must never crash the host renderer.

  readonly handleMouse = (event: TuiMouseEvent) => rescue(() => {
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
        const timer = setTimeout(() => rescue(() => {
          if (this.projectClick !== timer) return undefined;
          this.projectClick = undefined;
          const project = this.data?.projects.find((candidate) => candidate.cwd === cwd);
          return project ? this.act({ type: "project", project }) : undefined;
        }, () => undefined), PROJECT_CLICK_DELAY); // a late click cannot crash after state changed.
        this.projectClick = timer;
        timer.unref();
      }
    } else this.act(action);
    return { handled: true };
  }, () => undefined);

  readonly render = (width: number): readonly string[] => rescue(() => this.currentLayout(width)?.lines ?? [], () => []);
}

const viewerScroll = (data: string, scroll: number, height: number): number | undefined => matchesKey(data, "up") ? Math.max(0, scroll - 1)
  : matchesKey(data, "down") ? scroll + 1 : matchesKey(data, "pageUp") ? Math.max(0, scroll - height) : matchesKey(data, "pageDown") ? scroll + height
  : matchesKey(data, "home") ? 0 : matchesKey(data, "end") ? Number.MAX_SAFE_INTEGER : undefined;

export async function viewSidebarSession(ctx: ExtensionContext, file: string, viewed: () => void): Promise<void> {
  const entries = parseSessionEntries(await readFile(file, "utf8"));
  const header = firstSessionHeader(entries);
  if (!header) throw new Error("invalid session file");
  const manager = SessionManager.inMemory(header.cwd, undefined, entries);
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const content = new Container();
    const messages = branchMessages(manager.getBranch(), { summaries: false });
    let prompts = 0;
    withUserPromptIterations(messages.flatMap((message) => message.role === "user" ? [++prompts] : []),
      () => new TranscriptRenderer({ tui, hideThinking: true }).render(content, messages, { cwd: manager.getCwd() }));
    let scroll = Number.MAX_SAFE_INTEGER;
    let height = 1;
    let acknowledged = false;
    let state = { cachedWidth: -1, contentLines: [] as string[], titleLine: "" };
    const cacheWidth = (width: number): void => {
      if (width === state.cachedWidth) return;
      state = { cachedWidth: width, contentLines: [...content.render(width)],
        titleLine: theme.fg("muted", sectionLine(clean(manager.getSessionName() ?? directoryLabel(manager.getCwd())), width)) };
    };
    return {
      invalidate: () => {
        state = { cachedWidth: -1, contentLines: [], titleLine: "" };
        content.invalidate();
      },
      render: (width) => rescue(() => {
        cacheWidth(width);
        height = Math.max(1, Math.floor((Number.isFinite(tui.terminal.rows) ? tui.terminal.rows : 1) * 0.85) - 1);
        scroll = Math.min(scroll, Math.max(0, state.contentLines.length - height));
        if (!acknowledged) {
          acknowledged = true;
          viewed();
        }
        return [state.titleLine, ...state.contentLines.slice(scroll, scroll + height)];
      }, () => []),
      handleInput: (data) => bestEffort(() => {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return done();
        scroll = viewerScroll(data, scroll, height) ?? scroll;
        tui.requestRender();
      }), // overlay input stays contained.
      handleMouse: (event) => rescue(() => {
        cacheWidth(event.width);
        if (event.type === "wheel") {
          scroll = Math.max(0, scroll + (event.wheelDelta ?? 0));
          return { handled: true };
        }
        if (event.y < 1) return undefined;
        return content.handleMouse({ ...event, y: event.y - 1 + scroll, height: state.contentLines.length });
      }, () => undefined),
    };
  }, { overlay: true, overlayOptions: { width: "86%", maxHeight: "90%" } });
}
