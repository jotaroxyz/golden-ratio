import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineConfigSection, readSection, readSectionSnapshotSync, updateSection, type ConfigSection } from "../config.ts";
import type { SessionFacts } from "../session-facts.ts";
import { qolHistoryPath } from "../paths.ts";
import { contributeSettings, toggleSetting } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { isRecord } from "../util.ts";
import { registerAutoResume, registerContinueCommand } from "./auto-resume.ts";
import { registerBashqol, registerPowerShellqol } from "./bashqol.ts";
import { createBackgroundJobs, registerJobsCommand } from "./bash-process.ts";
import { registerRepeatGuard } from "./repeat-guard.ts";
import { installCopyCommand } from "./copy.ts";
import { installHistory } from "./history.ts";
import { registerShellEditCounts } from "./shell-receipts.ts";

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

export default function qol(pi: ExtensionAPI, facts?: SessionFacts): void {
  let config: QolConfig = qolConfigSchema.parse({});
  let tui = false;
  try {
    config = readSectionSnapshotSync("qol").value;
  } catch {
    // An unreadable config leaves every qol feature off until a session_start read succeeds.
    config = { history: false, shellEdits: false, bashqol: false, repeatGuard: false, autoResume: false };
  }
  let dispose: (() => void) | undefined;
  let disposeCopy: (() => void) | undefined;
  const apply = (ctx: ExtensionContext) => {
    dispose?.();
    dispose = undefined;
    if (ctx.mode !== "tui" || !config.history) return;
    dispose = installHistory(qolHistoryPath(), (error) => ctx.ui.notify(`qol history: ${String(error)}`, "warning"));
  };
  const applyCopy = (ctx: ExtensionContext) => {
    disposeCopy?.();
    disposeCopy = undefined;
    if (ctx.mode === "tui") disposeCopy = installCopyCommand(ctx);
  };

  const jobs = createBackgroundJobs();
  const refreshers = [registerBashqol(pi, () => config.bashqol, jobs.add), registerPowerShellqol(pi, () => config.bashqol)];
  const refreshShellqol = () => refreshers.forEach((refresh) => refresh());
  registerJobsCommand(pi, jobs);
  const guard = registerRepeatGuard(pi, () => config.repeatGuard);
  registerAutoResume(pi, () => config.autoResume, facts);
  registerContinueCommand(pi);
  registerShellEditCounts(pi, () => tui && config.shellEdits);

  const settings = [
    ["history", "persistent history", (_enabled: boolean, ctx: ExtensionCommandContext) => apply(ctx)],
    ["shellEdits", "shell edit counts", undefined],
    ["bashqol", "bash qol", (enabled: boolean, ctx: ExtensionCommandContext) =>
      !enabled && typeof ctx.reload === "function" ? ctx.reload() : refreshShellqol()],
    ["repeatGuard", "repeat guard", (enabled: boolean) => void (!enabled && guard.reset())],
    ["autoResume", "auto-resume", undefined],
  ] as const;
  contributeSettings(pi, () => settings.map(([key, label, after]) => toggleSetting({
    id: `qol.${key}`,
    label: (on) => `${label} ${on ? "on" : "off"}`,
    get: () => config[key],
    set: async (enabled, ctx) => {
      await updateSection("qol", { [key]: enabled });
      config[key] = enabled;
      await after?.(enabled, ctx);
    },
  })));

  pi.on("agent_settled", () => void jobs.killAll());
  pi.on("session_start", async (_event, ctx) => {
    tui = ctx.mode === "tui";
    guard.reset();
    try {
      config = await readSection("qol");
      refreshShellqol();
      if (tui) {
        applyCopy(ctx);
        apply(ctx);
      }
    } catch (error) {
      ctx.ui.notify(`qol: ${String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", () => {
    tui = false;
    guard.reset();
    jobs.killAll();
    dispose?.();
    dispose = undefined;
    disposeCopy?.();
    disposeCopy = undefined;
  });
}

export const subsystem: Subsystem = { id: "qol", init: (runtime) => qol(runtime.pi, runtime.facts) };
