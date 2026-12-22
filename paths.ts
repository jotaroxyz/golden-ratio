import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

interface NormalizedPath {
  /** Canonical identity: host-independent lexical form, case-folded only for Windows paths. */
  readonly key: string;
  readonly windows: boolean;
}

const UNC_DEVICE = "\\\\?\\UNC\\";
const DEVICE = "\\\\?\\";
const DOS_DEVICE = "\\\\.\\";

const stripWindowsPrefix = (value: string): string => {
  const prefix = value.replaceAll("/", "\\").toUpperCase();
  if (prefix.startsWith(UNC_DEVICE.toUpperCase())) return `\\\\${value.slice(UNC_DEVICE.length)}`;
  if (prefix.startsWith(DEVICE) || prefix.startsWith(DOS_DEVICE)) return value.slice(4);
  return value;
};

const formatWindows = (value: string): string | undefined => {
  const stripped = stripWindowsPrefix(value);
  if (!/^[A-Za-z]:[\\/]/.test(stripped) && !/^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(stripped)) return undefined;
  let display = win32.normalize(stripped).replaceAll("\\", "/");
  if (!/^[A-Za-z]:\/$/.test(display)) display = display.replace(/\/+$/, "");
  return display;
};

const formatPosix = (value: string): string => {
  const display = posix.normalize(value);
  return display.length > 1 ? display.replace(/\/+$/, "") : display;
};

const isWindowsSyntax = (value: string): boolean =>
  /^[A-Za-z]:/.test(value) || value.startsWith("\\\\") || value.startsWith("//")
  || value.startsWith(DEVICE) || value.startsWith(DOS_DEVICE);

const normalizeProjectPath = (directory: string): NormalizedPath | undefined => {
  if (directory.trim() === "" || directory.includes("\0")) return undefined;
  if (isWindowsSyntax(directory)) {
    let display = formatWindows(directory);
    if (display === undefined) return undefined;
    if (process.platform === "win32") {
      try {
        const canonical = realpathSync.native(win32.normalize(stripWindowsPrefix(directory)));
        display = formatWindows(canonical) ?? display;
      } catch {}
    }
    return { key: display.toLowerCase(), windows: true };
  }
  if (!directory.startsWith("/")) return undefined;
  let display = formatPosix(directory);
  if (process.platform !== "win32") {
    try {
      display = formatPosix(realpathSync.native(display));
    } catch {}
  }
  return { key: display, windows: false };
};

const labelOf = (path: NormalizedPath): string => {
  const { key, windows } = path;
  if (key === "/") return "/";
  if (windows && /^[a-z]:\/$/.test(key)) return key;
  const trimmed = key.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  const label = index >= 0 ? trimmed.slice(index + 1) : trimmed;
  return label || "unknown";
};

export interface ProjectIdentity {
  readonly key: string;
  readonly label: string;
}

/** One canonical project identity for both grouping keys and display labels; missing/relative paths have an empty key. */
export function projectIdentity(directory: string): ProjectIdentity {
  const normalized = normalizeProjectPath(directory);
  if (normalized === undefined) return { key: "", label: "unknown" };
  return { key: normalized.key, label: labelOf(normalized) };
}

export function projectKey(directory: string): string {
  return projectIdentity(directory).key;
}

export const projectLabel = (cwd: string): string => projectIdentity(cwd).label;

/** Root directory for all golden-ratio state. */
export const dataDir = (): string => join(getAgentDir(), "golden-ratio");
/** Shared cross-feature config document. */
export const configPath = (): string => join(dataDir(), "config.json");
/** Host session transcript root read by Flex usage and Piutify history. */
export const hostSessionsDir = (): string => join(getAgentDir(), "sessions");
/** Subagent transcript root written by agents and scanned/skipped by Flex and Piutify. */
export const subagentSessionsDir = (): string => join(dataDir(), "subagents");
export const hostAuthPath = (): string => join(getAgentDir(), "auth.json");
export const hostModelsPath = (): string => join(getAgentDir(), "models.json");
export const usageCachePath = (): string => join(dataDir(), "flex", "usage-cache.json");
export const qolHistoryPath = (): string => join(dataDir(), "qol", "history.jsonl");
export const systemPromptHistoryPath = (): string => join(dataDir(), "system-prompt", "history.json");
export const subagentDir = (parentId: string): string =>
  join(subagentSessionsDir(), createHash("sha256").update(parentId).digest("hex"));
