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

/** Fail-closed qol configuration for unreadable config: every feature off. */
export function disabledQolConfig(): QolConfig {
  return { history: false, shellEdits: false, bashqol: false, repeatGuard: false, autoResume: false };
}

/** Read the current effective qol config, throwing on an unreadable config document. */
export function readQolConfig(): QolConfig {
  return readSectionSnapshotSync("qol").value;
}

/** Current qol config for feature decisions; an unreadable config turns every feature off. */
export function effectiveQolConfig(): QolConfig {
  try {
    return readQolConfig();
  } catch {
    return disabledQolConfig();
  }
}

/** Whether qol's shell tweaks are on; shares the single effective-config fail-closed policy. */
export function bashqolEnabled(): boolean {
  return effectiveQolConfig().bashqol;
}
