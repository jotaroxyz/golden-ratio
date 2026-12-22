import type { Theme } from "@earendil-works/pi-coding-agent";

export const columns = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

/** Stable per-palette cache key: the theme proxy itself is reused across theme changes. */
export const themeKey = (theme: Theme | undefined): unknown => {
  if (!theme) return theme;
  try {
    const colors = (theme as { colors?: unknown }).colors;
    if (colors !== undefined) return colors;
  } catch { /* fall back to resolved styles for theme shims. */ }
  const style = (run: () => string): string => {
    try { return run(); } catch { return ""; }
  };
  const key = [
    style(() => theme.fg("text", "")), style(() => theme.fg("accent", "")),
    style(() => theme.fg("muted", "")), style(() => theme.bg("selectedBg", "")),
  ].join("\0");
  return key.replaceAll("\0", "") ? key : theme;
};

export function rescue<T>(run: () => T, fallback: (error: unknown) => T): T {
  try {
    return run();
  } catch (error) {
    return fallback(error);
  }
}

export const attempt = <T>(run: () => T, fallback: T): T => rescue(run, () => fallback);
export const bestEffort = (run: () => void): void => { rescue(run, () => undefined); };
export const bestEfforts = (tasks: readonly (() => void)[]): void => { for (const task of tasks) bestEffort(task); };
