import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineConfigSection, readSection, readSectionSnapshotSync, updateSection, type ConfigSection } from "../config.ts";
import type { SessionFacts } from "../session-facts.ts";
import { qolHistoryPath } from "../paths.ts";
import { contributeSettings, toggleSetting } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { isRecord } from "../util.ts";
import { registerAutoResume } from "./auto-resume.ts";
import { registerBashqol, registerPowerShellqol } from "./bashqol.ts";
import { createBackgroundJobs, registerJobsCommand } from "./jobs.ts";
import { registerRepeatGuard } from "./repeat-guard.ts";
import { installHistory } from "./history.ts";
import { registerShellEditCounts } from "./shell-receipts.ts";

export interface QolConfig {
  history: boolean;
  shellEdits: boolean;
  bashqol: boolean;
  repeatGuard: boolean;
  autoResume: boolean;
}

export const qolConfigSchema: ConfigSection<QolConfig> = {
  parse(value) {
    const stored = isRecord(value) ? value : {};
    return {
      history: stored.history !== false,
      shellEdits: stored.shellEdits !== false,
      bashqol: stored.bashqol !== false,
      repeatGuard: stored.repeatGuard === true,
      autoResume: stored.autoResume === true,
    };
  },
  serialize: (value) => ({
    history: value.history,
    shellEdits: value.shellEdits,
    bashqol: value.bashqol,
    repeatGuard: value.repeatGuard,
    autoResume: value.autoResume,
  }),
};
defineConfigSection("qol", qolConfigSchema);

export default function qol(pi: ExtensionAPI, facts?: SessionFacts): void {
  let history = true;
  let shellEdits = true;
  let bashqol = true;
  let repeatGuard = false;
  let autoResume = false;
  let tui = false;
  try {
    ({ history, shellEdits, bashqol, repeatGuard, autoResume } = readSectionSnapshotSync("qol").value);
  } catch {
    // An unreadable config leaves every qol feature off until a session_start read succeeds.
    history = shellEdits = bashqol = repeatGuard = autoResume = false;
  }
  let dispose: (() => void) | undefined;
  const cleanup = () => {
    dispose?.();
    dispose = undefined;
  };
  const apply = (ctx: ExtensionContext) => {
    cleanup();
    if (ctx.mode !== "tui" || !history) return;
    dispose = installHistory(qolHistoryPath(), (error) => {
      ctx.ui.notify(`qol history: ${String(error)}`, "warning");
    });
  };

  const jobs = createBackgroundJobs();
  const refreshBashqol = registerBashqol(pi, () => bashqol, (job) => { jobs.add(job); });
  const refreshPowerShellqol = registerPowerShellqol(pi, () => bashqol);
  const refreshShellqol = () => {
    refreshBashqol();
    refreshPowerShellqol();
  };
  registerJobsCommand(pi, jobs);
  const guard = registerRepeatGuard(pi, () => repeatGuard);
  registerAutoResume(pi, () => autoResume, facts);

  registerShellEditCounts(pi, () => tui && shellEdits);
  contributeSettings(pi, () => [
    toggleSetting({
      id: "qol.history",
      label: (on) => `persistent history ${on ? "on" : "off"}`,
      get: () => history,
      set: async (enabled, ctx) => {
        await updateSection("qol", { history: enabled });
        history = enabled;
        apply(ctx);
      },
    }),
    toggleSetting({
      id: "qol.shellEdits",
      label: (on) => `shell edit counts ${on ? "on" : "off"}`,
      get: () => shellEdits,
      set: async (enabled) => {
        await updateSection("qol", { shellEdits: enabled });
        shellEdits = enabled;
      },
    }),
    toggleSetting({
      id: "qol.bashqol",
      label: (on) => `bash qol ${on ? "on" : "off"}`,
      get: () => bashqol,
      set: async (enabled, ctx) => {
        await updateSection("qol", { bashqol: enabled });
        bashqol = enabled;
        if (!enabled && typeof ctx.reload === "function") {
          await ctx.reload();
          return;
        }
        refreshShellqol();
      },
    }),
    toggleSetting({
      id: "qol.repeatGuard",
      label: (on) => `repeat guard ${on ? "on" : "off"}`,
      get: () => repeatGuard,
      set: async (enabled) => {
        await updateSection("qol", { repeatGuard: enabled });
        repeatGuard = enabled;
        if (!enabled) guard.reset();
      },
    }),
    toggleSetting({
      id: "qol.autoResume",
      label: (on) => `auto-resume ${on ? "on" : "off"}`,
      get: () => autoResume,
      set: async (enabled) => {
        await updateSection("qol", { autoResume: enabled });
        autoResume = enabled;
      },
    }),
  ]);

  pi.on("agent_settled", () => {
    jobs.killAll();
  });
  pi.on("session_start", async (_event, ctx) => {
    tui = ctx.mode === "tui";
    guard.reset();
    try {
      ({ history, shellEdits, bashqol, repeatGuard, autoResume } = await readSection("qol"));
      refreshShellqol();
      if (tui) apply(ctx);
    } catch (error) {
      ctx.ui.notify(`qol: ${String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", () => {
    tui = false;
    guard.reset();
    jobs.killAll();
    cleanup();
  });
}

export const subsystem: Subsystem = { id: "qol", init: (runtime) => qol(runtime.pi, runtime.facts) };
