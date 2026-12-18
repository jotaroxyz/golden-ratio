import { createHash } from "node:crypto";
import { join, resolve, win32 } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export function projectKey(directory: string): string {
  const windows = process.platform === "win32" || /^[a-z]:[\\/]|^[\\/]{2}/i.test(directory);
  const normalized = windows ? win32.normalize(directory).replaceAll("\\", "/").toLowerCase() : resolve(directory);
  return normalized.replace(/\/+$/, "") || "/";
}

export const projectLabel = (cwd: string): string => {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).pop() || "unknown";
};

export const dataDir = (): string => join(getAgentDir(), "golden-ratio");
export const configPath = (): string => join(dataDir(), "config.json");
export const flexStateDir = (): string => join(dataDir(), "flex");
export const usageCachePath = (): string => join(flexStateDir(), "usage-cache.json");
export const presenceLockPath = (): string => join(flexStateDir(), "presence.pid");
export const processesDir = (): string => join(flexStateDir(), "processes");
export const qolHistoryPath = (): string => join(dataDir(), "qol", "history.jsonl");
export const piutifyRoot = (): string => join(dataDir(), "piutify");
export const subagentSessionsDir = (): string => join(dataDir(), "subagents");
export const subagentDir = (parentId: string): string =>
  join(subagentSessionsDir(), createHash("sha256").update(parentId).digest("hex"));
export const hostSessionsDir = (): string => join(getAgentDir(), "sessions");
export const hostAuthPath = (): string => join(getAgentDir(), "auth.json");
export const hostModelsPath = (): string => join(getAgentDir(), "models.json");
