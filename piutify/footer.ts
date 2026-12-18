import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { SessionFacts } from "../session-facts.ts";
import { contextLabel, sidebarContext } from "./context.ts";
import { directoryLabel, sidebarCost } from "./sidebar.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";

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
  facts: SessionFacts;
  isCurrent: () => boolean;
  sidebar: SidebarService;
  terminal: TerminalService;
}

export function createFooter(deps: FooterDependencies) {
  const { ctx, tui, theme, footerData, facts, sidebar, terminal } = deps;
  const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
  let usageKey: string | undefined;
  let usageLabel = "";
  let sidebarUsageKey: string | undefined;
  let sidebarUsage = "";
  let sidebarSignature = "";
  const statusText = () => [...footerData.getExtensionStatuses().values()].filter(Boolean).join(" · ");
  const modelText = (model: ReturnType<typeof facts.snapshot>["model"]) => model?.name ?? model?.id ?? "no model";

  const refresh = () => {
    if (!sidebar.visible()) return;
    const snapshot = facts.snapshot();
    const model = snapshot.model;
    const key = `${ctx.sessionManager.getLeafId()}:${model?.provider}/${model?.id}`;
    if (key !== sidebarUsageKey) {
      sidebarUsageKey = key;
      sidebarUsage = sidebarContext(ctx, sidebarCost(ctx.sessionManager.getEntries()));
    }
    const data = {
      cwd: ctx.cwd,
      elapsed: snapshot.elapsedMs,
      working: snapshot.working,
      turns: snapshot.turns,
      model: modelText(model),
      thinking: snapshot.thinking,
      context: sidebarUsage,
      statuses: statusText(),
      projects: sidebar.rows,
    };
    const signature = JSON.stringify([
      data.working, Math.floor(data.elapsed / 1000), data.turns, data.model, data.thinking,
      data.context, data.statuses, sidebar.signature,
    ]);
    if (signature === sidebarSignature) return;
    sidebarSignature = signature;
    sidebar.update(data);
  };

  let shimmerFrame = 0;
  const shimmer = setInterval(() => {
    if (!deps.isCurrent() || ctx.isIdle()) return;
    if (sidebar.visible()) { sidebar.animate(); return; }
    shimmerFrame++;
    tui.requestRender();
  }, 80);
  shimmer.unref();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(shimmer);
    unsubscribe();
  };

  return {
    dispose,
    refresh,
    invalidate() {
      terminal.canvas?.apply(theme);
    },
    render(width: number): string[] {
      if (!deps.isCurrent()) return [];
      // pi reapplies its saved cursor setting after session_start during /reload.
      if (terminal.restoreTerminal && !tui.getShowHardwareCursor()) tui.setShowHardwareCursor(true);
      if (sidebar.visible()) { refresh(); return []; }
      sidebar.unfocus();
      const statuses = statusText();
      const snapshot = facts.snapshot();
      const level = snapshot.thinking;
      const model = snapshot.model;
      const modelLabel = modelText(model);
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
