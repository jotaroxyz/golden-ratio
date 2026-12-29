import { createHash } from "node:crypto";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export { projectIdentity, projectKey, projectLabel, type ProjectIdentity } from "./project-path.ts";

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
