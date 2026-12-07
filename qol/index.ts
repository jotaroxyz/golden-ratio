import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dataDir, readConfig, updateConfig } from "../config.ts";
import { contributeSettings } from "../settings.ts";
import { installHistory } from "./history.ts";
import { registerShellEditCounts } from "./shell-receipts.ts";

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
    dispose = installHistory(join(dataDir(), "qol", "history.jsonl"), (error) => {
      ctx.ui.notify(`qol history: ${String(error)}`, "warning");
    });
  };

  registerShellEditCounts(pi, () => tui && shellEdits);
  contributeSettings(pi, () => [{
    id: "qol.history",
    label: `persistent history ${history ? "on" : "off"}`,
    open: async (ctx) => {
      const enabled = !history;
      await updateConfig("qol", { history: enabled });
      history = enabled;
      apply(ctx);
    },
  }, {
    id: "qol.shellEdits",
    label: `shell edit counts ${shellEdits ? "on" : "off"}`,
    open: async (_ctx) => {
      const enabled = !shellEdits;
      await updateConfig("qol", { shellEdits: enabled });
      shellEdits = enabled;
    },
  }]);

  pi.on("session_start", async (_event, ctx) => {
    tui = ctx.mode === "tui";
    if (!tui) return;
    try {
      const config = (await readConfig()).qol;
      history = !(config && typeof config === "object" && "history" in config && config.history === false);
      shellEdits = !(config && typeof config === "object" && "shellEdits" in config && config.shellEdits === false);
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
