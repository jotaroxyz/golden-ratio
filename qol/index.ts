import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineConfigSection, readSection, readSectionSnapshotSync, updateSection, type ConfigSection } from "../config.ts";
import { qolHistoryPath } from "../paths.ts";
import { contributeSettings } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { isRecord } from "../util.ts";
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
}

export const qolConfigSchema: ConfigSection<QolConfig> = {
  parse(value) {
    const stored = isRecord(value) ? value : {};
    return {
      history: stored.history !== false,
      shellEdits: stored.shellEdits !== false,
      bashqol: stored.bashqol !== false,
      repeatGuard: stored.repeatGuard === true,
    };
  },
  serialize: (value) => ({
    history: value.history,
    shellEdits: value.shellEdits,
    bashqol: value.bashqol,
    repeatGuard: value.repeatGuard,
  }),
};
defineConfigSection("qol", qolConfigSchema);

export default function qol(pi: ExtensionAPI): void {
  let history = true;
  let shellEdits = true;
  let bashqol = true;
  let repeatGuard = false;
  let tui = false;
  try {
    ({ history, shellEdits, bashqol, repeatGuard } = readSectionSnapshotSync("qol").value);
  } catch {
    // session_start reports config read failures.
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

  registerShellEditCounts(pi, () => tui && shellEdits);
  contributeSettings(pi, () => [{
    id: "qol.history",
    label: `persistent history ${history ? "on" : "off"}`,
    open: async (ctx) => {
      const enabled = !history;
      await updateSection("qol", { history: enabled });
      history = enabled;
      apply(ctx);
    },
  }, {
    id: "qol.shellEdits",
    label: `shell edit counts ${shellEdits ? "on" : "off"}`,
    open: async (_ctx) => {
      const enabled = !shellEdits;
      await updateSection("qol", { shellEdits: enabled });
      shellEdits = enabled;
    },
  }, {
    id: "qol.bashqol",
    label: `bash qol ${bashqol ? "on" : "off"}`,
    open: async (ctx) => {
      const enabled = !bashqol;
      await updateSection("qol", { bashqol: enabled });
      bashqol = enabled;
      if (!enabled && typeof ctx.reload === "function") {
        await ctx.reload();
        return;
      }
      refreshShellqol();
    },
  }, {
    id: "qol.repeatGuard",
    label: `repeat guard ${repeatGuard ? "on" : "off"}`,
    open: async (_ctx) => {
      const enabled = !repeatGuard;
      await updateSection("qol", { repeatGuard: enabled });
      repeatGuard = enabled;
      if (!enabled) guard.reset();
    },
  }]);

  pi.on("agent_settled", () => {
    jobs.killAll();
  });
  pi.on("session_start", async (_event, ctx) => {
    tui = ctx.mode === "tui";
    guard.reset();
    try {
      ({ history, shellEdits, bashqol, repeatGuard } = await readSection("qol"));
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

export const subsystem: Subsystem = { id: "qol", dependencies: [], init: (runtime) => qol(runtime.pi) };
