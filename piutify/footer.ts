import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { TerminalCanvas } from "./canvas.ts";
import { contextLabel, sidebarContext } from "./context.ts";
import type { SidebarProject } from "./projects.ts";
import { directoryLabel, sidebarCost, type PiutifySidebar } from "./sidebar.ts";
import type { SessionTracker } from "./tracker.ts";

export function footerLine(left: string, right: string, width: number): string[] {
  width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  if (!width) return [];
  const singleLine = (text: string) => text.replace(/[\r\n\t\u2028\u2029]+/g, " ");
  const rightText = truncateToWidth(singleLine(right), width, "…");
  const leftText = truncateToWidth(singleLine(left), Math.max(0, width - visibleWidth(rightText) - 2), "…");
  if (!visibleWidth(leftText)) return [rightText];
  return [leftText + " ".repeat(width - visibleWidth(leftText) - visibleWidth(rightText)) + rightText];
}

const FOOTER_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const shimmerColors = ["thinkingHigh", "accent", "muted", "dim"] as const;

export function footerShimmer(text: string, theme: Theme, frame: number): string {
  const cells = Array.from(FOOTER_SEGMENTER.segment(text), ({ segment }) => segment);
  if (!cells.length) return "";
  const center = frame % cells.length;
  let output = "";
  for (let start = 0; start < cells.length;) {
    const distance = Math.abs(start - center);
    const color = shimmerColors[Math.min(distance, shimmerColors.length - 1)]!;
    let end = start + 1;
    while (end < cells.length && shimmerColors[Math.min(Math.abs(end - center), shimmerColors.length - 1)] === color) end++;
    output += theme.fg(color, cells.slice(start, end).join(""));
    start = end;
  }
  return output;
}

export interface FooterData {
  onBranchChange(listener: () => void): () => void;
  getExtensionStatuses(): ReadonlyMap<string, string | undefined>;
  getGitBranch(): string | null;
}

export interface FooterDependencies {
  ctx: ExtensionContext;
  tui: TUI;
  theme: Theme;
  footerData: FooterData;
  pi: ExtensionAPI;
  tracker: SessionTracker;
  currentModel: () => ExtensionContext["model"];
  isCurrent: () => boolean;
  sidebarVisible: () => boolean;
  sidebar: () => PiutifySidebar | undefined;
  projectRows: () => SidebarProject[];
  projectSignature: () => string;
  unfocusSidebar: () => void;
  canvas: () => TerminalCanvas | undefined;
  restoreTerminal: () => (() => void) | undefined;
  onRefresh: (refresh: () => void) => void;
  disposers: (() => void)[];
}

export function createFooter(deps: FooterDependencies) {
  const { ctx, tui, theme, footerData, pi, tracker } = deps;
  const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
  let usageKey: string | undefined;
  let usageLabel = "";
  let sidebarUsageKey: string | undefined;
  let sidebarUsage = "";
  let sidebarSignature = "";

  const refresh = () => {
    if (!deps.sidebarVisible()) return;
    const model = deps.currentModel();
    const key = `${ctx.sessionManager.getLeafId()}:${model?.provider}/${model?.id}`;
    if (key !== sidebarUsageKey) {
      sidebarUsageKey = key;
      sidebarUsage = sidebarContext(ctx, sidebarCost(ctx.sessionManager.getEntries()));
    }
    const data = {
      cwd: ctx.cwd, elapsed: tracker.elapsedMs, working: tracker.working, turns: tracker.turnCount,
      model: model?.name ?? model?.id ?? "no model", thinking: pi.getThinkingLevel(), context: sidebarUsage,
      statuses: [...footerData.getExtensionStatuses().values()].filter(Boolean).join(" · "), projects: deps.projectRows(),
    };
    const signature = JSON.stringify([data.working, Math.floor(data.elapsed / 1000), data.turns, data.model, data.thinking, data.context, data.statuses, deps.projectSignature()]);
    if (signature === sidebarSignature) return;
    sidebarSignature = signature;
    deps.sidebar()?.update(data);
  };
  deps.onRefresh(refresh);

  let shimmerFrame = 0;
  const shimmer = setInterval(() => {
    if (!deps.isCurrent() || ctx.isIdle()) return;
    if (deps.sidebarVisible()) { deps.sidebar()?.animate(); return; }
    shimmerFrame++;
    tui.requestRender();
  }, 80);
  shimmer.unref();
  let dispose = () => { clearInterval(shimmer); unsubscribe(); };
  const stop = () => { dispose(); dispose = () => {}; };
  deps.disposers.push(stop);
  return {
    dispose: stop,
    invalidate() {
      deps.canvas()?.apply(theme);
    },
    render(width: number): string[] {
      if (!deps.isCurrent()) return [];
      // pi reapplies its saved cursor setting after session_start during /reload.
      const restoreTerminal = deps.restoreTerminal();
      if (restoreTerminal && !tui.getShowHardwareCursor()) tui.setShowHardwareCursor(true);
      if (deps.sidebarVisible()) { refresh(); return []; }
      deps.unfocusSidebar();
      const statuses = [...footerData.getExtensionStatuses().values()].filter(Boolean).join(" · ");
      const level = pi.getThinkingLevel();
      const model = deps.currentModel();
      const modelLabel = model?.name ?? model?.id ?? "no model";
      const key = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId()}:${model?.provider}/${model?.id}`;
      if (key !== usageKey) {
        usageKey = key;
        usageLabel = contextLabel(ctx);
      }
      const directory = directoryLabel(ctx.cwd);
      const left = [directory, footerData.getGitBranch(), statuses].filter(Boolean).join(" · ");
      const right = [modelLabel, level === "off" ? "" : level, usageLabel].filter(Boolean).join(" · ");
      const lines = footerLine(left, right, width);
      return lines.map((line) => ctx.isIdle() ? theme.fg("dim", line) : footerShimmer(line, theme, shimmerFrame));
    },
  };
}
