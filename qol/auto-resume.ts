import { statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configPath, readSectionSnapshotSync } from "../config.ts";
import { AUTO_RESUME } from "../session.ts";
import { modelContextFilter, SessionFacts } from "../session-facts.ts";

let cache: { path: string; signature: string | undefined; enabled: boolean } | undefined;

function fileSignature(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Whether the qol auto-resume setting is on; unreadable config stays off. */
export function autoResumeEnabled(): boolean {
  try {
    const path = configPath();
    const signature = fileSignature(path);
    if (cache && cache.path === path && cache.signature === signature) return cache.enabled;
    const enabled = readSectionSnapshotSync("qol").value.autoResume;
    cache = { path, signature, enabled };
    return enabled;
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

export function registerAutoResume(
  pi: ExtensionAPI,
  enabled: () => boolean = autoResumeEnabled,
  facts?: SessionFacts,
): () => void {
  const owned = facts === undefined ? new SessionFacts(pi) : undefined;
  const source = facts ?? owned!;
  const keepMessage = modelContextFilter([AUTO_RESUME]);

  const offContext = pi.on("context", (event) => {
    let kept: typeof event.messages | undefined;
    for (let index = 0; index < event.messages.length; index++) {
      const message = event.messages[index]!;
      if (keepMessage(message)) kept?.push(message);
      else kept ??= event.messages.slice(0, index);
    }
    return kept ? { messages: kept } : undefined;
  });
  const offSettled = source.on("agent_settled", (event) => {
    if (event.outcome === "failed" && !event.aborted && enabled()) requestTurn(pi);
  });
  return () => {
    offContext();
    offSettled();
    owned?.dispose();
  };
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
