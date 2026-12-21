import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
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

/** Footer content prepared by the session controller; the footer only lays it out. */
export interface FooterView {
  active: boolean;
  sidebarVisible: boolean;
  idle: boolean;
  left: string;
  right: string;
}

export interface FooterDependencies {
  tui: TUI;
  theme: Theme;
  footerData: FooterData;
  terminal: TerminalService;
  view: () => FooterView;
}

/** Renders the controller-prepared footer view; scheduling and sidebar updates live outside it. */
export function createFooter(deps: FooterDependencies) {
  const { tui, theme, footerData, terminal } = deps;
  const unsubscribe = footerData.onBranchChange(() => {
    try { tui.requestRender(); } catch { /* a stale renderer cannot crash branch updates. */ }
  });
  let frame = 0;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try { unsubscribe(); } catch { /* releasing a stale footer listener cannot crash teardown. */ }
  };

  return {
    dispose,
    /** Advance the shimmer frame while the footer is the visible work indicator. */
    tick() {
      if (disposed) return;
      frame++;
      try { tui.requestRender(); } catch { /* a stopped renderer cannot crash animation. */ }
    },
    invalidate() {
      terminal.canvas?.apply(theme);
    },
    render(width: number): string[] {
      try {
        const view = deps.view();
        if (!view.active) return [];
        // pi reapplies its saved cursor setting after session_start during /reload.
        if (terminal.restoreTerminal && !tui.getShowHardwareCursor()) tui.setShowHardwareCursor(true);
        if (view.sidebarVisible) return [];
        const lines = footerLine(view.left, view.right, width);
        return lines.map((line) => view.idle ? theme.fg("dim", line) : footerShimmer(line, theme, frame));
      } catch { return []; }
    },
  };
}
