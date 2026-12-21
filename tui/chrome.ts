import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function borderText(theme: Theme, width: number, left = "", right = ""): string {
  const rule = (length: number) => theme.fg("dim", "─".repeat(Math.max(0, length)));
  if (width < 5 || (!left && !right)) return rule(width);
  const available = width - 2;
  const leftReserve = left ? Math.min(visibleWidth(left) + 2, Math.floor(available * 0.6)) + 1 : 0;
  const suffix = right ? truncateToWidth(` ${right} `, Math.max(0, available - leftReserve), "…") : "";
  const suffixWidth = suffix ? visibleWidth(suffix) : 0;
  const prefix = left ? truncateToWidth(` ${left} `, Math.max(0, available - suffixWidth - (suffix ? 1 : 0)), "…") : "";
  return rule(1) + prefix + rule(available - visibleWidth(prefix) - suffixWidth) + suffix + rule(1);
}

export function sectionLine(label: string, width: number): string {
  const prefix = truncateToWidth(`${label} `, width, "");
  return prefix + "─".repeat(Math.max(0, width - visibleWidth(prefix)));
}

/** Join prefitted cells with dim vertical rules. */
export function frameRow(theme: Theme, cells: readonly string[], bar = theme.fg("dim", "│")): string {
  return bar + cells.join(bar) + bar;
}
