import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readSectionSnapshotSync } from "../config.ts";
import { AUTO_RESUME } from "../session.ts";
import { modelContextFilter, SessionFacts } from "../session-facts.ts";

/** Whether the qol auto-resume setting is on; unreadable config stays off. */
export function autoResumeEnabled(): boolean {
  try {
    return readSectionSnapshotSync("qol").value.autoResume;
  } catch {
    return false;
  }
}

/**
 * Resume the main session after a failed run, as many times in a row as it fails.
 * Aborted runs are user stops and stay stopped. Failed assistant responses and the
 * synthetic resume message stay out of the model context so each retry replays the
 * interrupted request instead of a transcript full of errors.
 */
function requestTurn(pi: ExtensionAPI): void {
  pi.sendMessage({ customType: AUTO_RESUME, content: "", display: false }, { triggerTurn: true });
}

export function registerAutoResume(pi: ExtensionAPI, enabled: () => boolean = autoResumeEnabled, facts = new SessionFacts(pi)): void {
  const keepMessage = modelContextFilter([AUTO_RESUME]);

  pi.on("context", (event) => ({ messages: event.messages.filter(keepMessage) }));
  facts.on("agent_settled", (event) => {
    if (event.outcome === "failed" && !event.aborted && enabled()) requestTurn(pi);
  });
}

export function registerContinueCommand(pi: ExtensionAPI): void {
  pi.registerCommand("continue", {
    description: "resume without a user message",
    handler(_args, ctx) {
      if (!ctx.isIdle()) {
        ctx.ui.notify("agent is still running", "warning");
        return Promise.resolve();
      }
      requestTurn(pi);
      return Promise.resolve();
    },
  });
}
