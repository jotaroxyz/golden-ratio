import { defineConfigSection, readSectionSnapshotSync, type ConfigSection } from "../config.ts";
import { isRecord } from "../util.ts";

export interface QolConfig {
  history: boolean;
  shellEdits: boolean;
  bashqol: boolean;
  repeatGuard: boolean;
  autoResume: boolean;
}

const QOL_KEYS = ["history", "shellEdits", "bashqol", "repeatGuard", "autoResume"] as const;
const DEFAULT_ON = new Set(["history", "shellEdits", "bashqol"]);

export const qolConfigSchema: ConfigSection<QolConfig> = {
  parse: (value) => {
    const stored = isRecord(value) ? value : {};
    return Object.fromEntries(
      QOL_KEYS.map((key) => [key, DEFAULT_ON.has(key) ? stored[key] !== false : stored[key] === true]),
    ) as unknown as QolConfig;
  },
  serialize: (value) => Object.fromEntries(QOL_KEYS.map((key) => [key, value[key]])),
};
defineConfigSection("qol", qolConfigSchema);

/** Whether qol's shell tweaks are on for sessions that read settings directly; an unreadable config leaves them off. */
export function bashqolEnabled(): boolean {
  try {
    return readSectionSnapshotSync("qol").value.bashqol;
  } catch {
    return false;
  }
}
