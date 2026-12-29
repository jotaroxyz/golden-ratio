import { posix, win32 } from "node:path";

interface NormalizedPath {
  /** Canonical identity: host-independent lexical form, case-folded only for Windows paths. */
  readonly key: string;
  /** Lexically normalized path preserving original case for display labels. */
  readonly display: string;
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
    const display = formatWindows(directory);
    if (display !== undefined) return { key: display.toLowerCase(), display, windows: true };
  }
  if (!directory.startsWith("/")) return undefined;
  const display = formatPosix(directory);
  return { key: display, display, windows: false };
};

const labelOf = (path: NormalizedPath): string => {
  const { display, windows } = path;
  if (display === "/") return "/";
  if (windows && /^[A-Za-z]:\/$/.test(display)) return display;
  const trimmed = display.replace(/\/+$/, "");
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
