import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineConfigSection, readSection, updateSection, type ConfigSection } from "../config.ts";
import { qolHistoryPath } from "../paths.ts";
import { contributeSettings } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { isRecord } from "../util.ts";
import { installHistory } from "./history.ts";
import { registerShellEditCounts } from "./shell-receipts.ts";

export interface QolConfig {
  history: boolean;
  shellEdits: boolean;
}

export const qolConfigSchema: ConfigSection<QolConfig> = {
  parse(value) {
    const stored = isRecord(value) ? value : {};
    return { history: stored.history !== false, shellEdits: stored.shellEdits !== false };
  },
  serialize: (value) => ({ history: value.history, shellEdits: value.shellEdits }),
};
defineConfigSection("qol", qolConfigSchema);

export default function qol(pi: ExtensionAPI): void {
  let history = true;
  let shellEdits = true;
  let tui = false;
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
  }]);

  pi.on("session_start", async (_event, ctx) => {
    tui = ctx.mode === "tui";
    if (!tui) return;
    try {
      ({ history, shellEdits } = await readSection("qol"));
      apply(ctx);
    } catch (error) {
      ctx.ui.notify(`qol history: ${String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", () => {
    tui = false;
    cleanup();
  });
}

export const subsystem: Subsystem = { id: "qol", dependencies: [], init: qol };
