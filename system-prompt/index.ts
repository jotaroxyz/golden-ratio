import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usePromptPipeline, type PromptPipeline } from "../prompt.ts";
import type { SessionGuard, SessionIdentity } from "../session-facts.ts";
import { contributeSettings } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { openBrowser } from "../web.ts";
import { loadActiveConfig, loadConfig, loadRevision, saveConfig } from "./config.ts";
import { capturePrompt } from "./host.ts";
import { createPromptProfileAdapter, disabledToolsOf } from "./profile.ts";
import type { EditorState, PromptConfig } from "./model.ts";
import { ErrorReporter } from "../util.ts";
import { startEditor, type Editor } from "./server.ts";

export default function systemPrompt(pi: ExtensionAPI): void {
  installSystemPrompt(pi, usePromptPipeline(pi));
}

export function installSystemPrompt(pi: ExtensionAPI, pipeline: PromptPipeline, session?: SessionGuard): void {
  let context: ExtensionCommandContext | undefined;
  let contextToken: SessionIdentity | undefined;
  let applied: EditorState["applied"] = null;
  let editor: Promise<Editor> | undefined;
  let promptContext: ExtensionContext | undefined;
  const errors = new ErrorReporter((message) => {
    const ui = promptContext?.ui ?? context?.ui;
    ui?.notify(`system prompt: ${message}`, "warning");
  });
  const local = session ? undefined : { active: true, generation: 0 };
  const guard: SessionGuard = session ?? {
    identity: () => ({ key: "system-prompt:local", generation: local!.generation }),
    isCurrent: (identity) => local !== undefined && local.active && identity !== undefined
      && identity.key === "system-prompt:local" && identity.generation === local.generation,
  };
  if (!session) {
    const off = pi.on("session_start", () => {
      if (local) { local.active = true; local.generation++; }
    });
    void off;
  }
  const liveContext = (token: SessionIdentity): ExtensionCommandContext | undefined =>
    guard.isCurrent(token) && contextToken !== undefined && guard.isCurrent(contextToken) ? context : undefined;

  async function liveSnapshot(config?: PromptConfig, token: SessionIdentity = guard.identity()) {
    const live = liveContext(token);
    if (!guard.isCurrent(token) || !live) throw new Error("system prompt session is closed");
    const model = live.model;
    const hostBase = structuredClone(live.getSystemPromptOptions());
    const disabled = disabledToolsOf(config ?? (await loadActiveConfig()).config);
    if (!guard.isCurrent(token)) throw new Error("system prompt session is closed");
    const options = pipeline.preview(hostBase, { profile: { disabledTools: disabled } });
    return capturePrompt(options, { model });
  }

  async function open(ctx: ExtensionCommandContext): Promise<void> {
    const token = guard.identity();
    if (!guard.isCurrent(token)) return;
    context = ctx;
    contextToken = token;
    try {
      await liveSnapshot(undefined, token);
      if (!guard.isCurrent(token)) return;
      const panel = await (editor ??= startEditor({
        state: async () => {
          const stateToken = guard.identity();
          const document = await loadConfig();
          const snapshot = await liveSnapshot(document.config, stateToken);
          return { ...document, snapshot, applied };
        },
        save: saveConfig, history: loadRevision,
      }).catch((error) => { editor = undefined; throw error; }));
      if (!guard.isCurrent(token)) return;
      const opened = ctx.mode === "tui" && openBrowser(panel.url);
      if (ctx.hasUI) ctx.ui.notify(`${opened ? "system prompt opened" : "open"} · ${panel.url}`, "info");
      else pi.sendMessage({ customType: "system-prompt", content: panel.url, display: true });
    } catch (error) {
      if (guard.isCurrent(token)) throw error;
    }
  }

  pipeline.setProfile(createPromptProfileAdapter({
    guard,
    baseOptions: () => context && contextToken && guard.isCurrent(contextToken) ? context.getSystemPromptOptions() : undefined,
    onApplied: (value) => { applied = value; errors.reset(); },
    reportError: (error, ctx) => {
      promptContext = ctx;
      errors.report(error);
    },
  }));

  pi.registerCommand("system-prompt", { description: "open the system prompt workbench", handler: (_args, ctx) => open(ctx) });
  contributeSettings(pi, [{ id: "system-prompt", label: "system prompt", open, run: (_args, ctx) => open(ctx) }]);

  pi.on("agent_start", (_event, ctx) => {
    if (applied && contextToken && guard.isCurrent(contextToken)) applied = { ...applied, prompt: ctx.getSystemPrompt() };
  });

  pi.on("session_shutdown", async () => {
    if (local) { local.active = false; local.generation++; }
    context = undefined;
    contextToken = undefined;
    promptContext = undefined;
    applied = null;
    errors.reset();
    pipeline.reset();
    const pending = editor;
    editor = undefined;
    await pending?.then((panel) => panel.close(), () => {});
  });
}

export const subsystem: Subsystem = {
  id: "system-prompt",
  init: (runtime) => installSystemPrompt(runtime.pi, runtime.prompt, runtime.facts),
};
