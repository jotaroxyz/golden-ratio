import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { updateSection } from "../config.ts";
import type { SessionFacts } from "../session-facts.ts";
import { qolHistoryPath } from "../paths.ts";
import { contributeSettings, toggleSetting } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { registerAutoResume, registerContinueCommand } from "./auto-resume.ts";
import { registerShellQol } from "./bashqol.ts";
import { createBackgroundJobs, registerJobsCommand } from "./bash-process.ts";
import { effectiveQolConfig, readQolConfig } from "./config.ts";
import { registerRepeatGuard } from "./repeat-guard.ts";
import { installCopyCommand } from "./copy.ts";
import { installHistory } from "./history.ts";
import { registerShellEditCounts } from "./shell-receipts.ts";

export default function qol(pi: ExtensionAPI, facts?: SessionFacts): void {
  let tui = false;
  let dispose: (() => void) | undefined;
  let disposeCopy: (() => void) | undefined;
  const apply = (ctx: ExtensionContext) => {
    dispose?.();
    dispose = undefined;
    if (ctx.mode !== "tui" || !effectiveQolConfig().history) return;
    dispose = installHistory(qolHistoryPath(), (error) => ctx.ui.notify(`qol history: ${String(error)}`, "warning"));
  };
  const applyCopy = (ctx: ExtensionContext) => {
    disposeCopy?.();
    disposeCopy = undefined;
    if (ctx.mode === "tui") disposeCopy = installCopyCommand(ctx);
  };

  const jobs = createBackgroundJobs();
  const refreshShellqol = registerShellQol(pi, () => effectiveQolConfig().bashqol, jobs);
  registerJobsCommand(pi, jobs);
  const guard = registerRepeatGuard(pi, () => effectiveQolConfig().repeatGuard);
  registerAutoResume(pi, () => effectiveQolConfig().autoResume, facts);
  registerContinueCommand(pi);
  registerShellEditCounts(pi, () => tui && effectiveQolConfig().shellEdits);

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
    get: () => effectiveQolConfig()[key],
    set: async (enabled, ctx) => {
      await updateSection("qol", { [key]: enabled });
      await after?.(enabled, ctx);
    },
  })));

  pi.on("session_start", (_event, ctx) => {
    tui = ctx.mode === "tui";
    guard.reset();
    let configReadable = true;
    try {
      readQolConfig();
    } catch (error) {
      // effectiveQolConfig() fails closed to all features off; apply() disposes history below.
      configReadable = false;
      ctx.ui.notify(`qol: ${String(error)}`, "warning");
    }
    if (configReadable) {
      try {
        refreshShellqol();
      } catch (error) {
        ctx.ui.notify(`qol: ${String(error)}`, "warning");
      }
    }
    if (tui) {
      try {
        applyCopy(ctx);
        apply(ctx);
      } catch (error) {
        ctx.ui.notify(`qol: ${String(error)}`, "warning");
      }
    }
  });
  pi.on("session_shutdown", () => {
    tui = false;
    guard.reset();
    dispose?.();
    dispose = undefined;
    disposeCopy?.();
    disposeCopy = undefined;
  });
}

export const subsystem: Subsystem = { id: "qol", init: (runtime) => qol(runtime.pi, runtime.facts) };
