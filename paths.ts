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

// Compatibility shims for out-of-scope consumers. Their owners are:
// - usageCachePath: flex/processes.ts (update flex/activity-service.ts, flex/panel-controller.ts)
// - qolHistoryPath: qol/history.ts (update qol/index.ts)
// - subagentDir: agents/subagents.ts (update agents/subagents.ts)
export const usageCachePath = (): string => join(dataDir(), "flex", "usage-cache.json");
export const qolHistoryPath = (): string => join(dataDir(), "qol", "history.jsonl");
export const subagentDir = (parentId: string): string =>
  join(subagentSessionsDir(), createHash("sha256").update(parentId).digest("hex"));
