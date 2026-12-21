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
  const state: {
    context?: ExtensionCommandContext;
    contextToken?: SessionIdentity;
    applied: EditorState["applied"];
    editor?: Promise<Editor>;
    promptContext?: ExtensionContext;
  } = { applied: null };
  const errors = new ErrorReporter((message) => (state.promptContext?.ui ?? state.context?.ui)?.notify(`system prompt: ${message}`, "warning"));
  const local = session ? undefined : { active: true, generation: 0 };
  const guard: SessionGuard = session ?? {
    identity: () => ({ key: "system-prompt:local", generation: local!.generation }),
    isCurrent: (identity) => local !== undefined && local.active && identity !== undefined && identity.key === "system-prompt:local" && identity.generation === local.generation,
  };
  if (!session) void pi.on("session_start", () => {
    if (local) Object.assign(local, { active: true, generation: local.generation + 1 });
  });
  const liveContext = (token: SessionIdentity): ExtensionCommandContext | undefined =>
    guard.isCurrent(token) && state.contextToken !== undefined && guard.isCurrent(state.contextToken) ? state.context : undefined;

  async function liveSnapshot(config?: PromptConfig, token: SessionIdentity = guard.identity()) {
    const live = liveContext(token);
    if (!live) throw new Error("system prompt session is closed");
    const hostBase = structuredClone(live.getSystemPromptOptions());
    const disabled = disabledToolsOf(config ?? (await loadActiveConfig()).config);
    if (!guard.isCurrent(token)) throw new Error("system prompt session is closed");
    return capturePrompt(pipeline.preview(hostBase, { profile: { disabledTools: disabled } }), { model: live.model });
  }

  async function open(ctx: ExtensionCommandContext): Promise<void> {
    const token = guard.identity();
    if (!guard.isCurrent(token)) return;
    Object.assign(state, { context: ctx, contextToken: token });
    try {
      await liveSnapshot(undefined, token);
      if (!guard.isCurrent(token)) return;
      const panel = await (state.editor ??= startEditor({
        state: async () => {
          const stateToken = guard.identity();
          const document = await loadConfig();
          return { ...document, snapshot: await liveSnapshot(document.config, stateToken), applied: state.applied };
        },
        save: saveConfig, history: loadRevision,
      }).catch((error) => {
        state.editor = undefined;
        throw error;
      }));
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
    baseOptions: () => state.context && state.contextToken && guard.isCurrent(state.contextToken) ? state.context.getSystemPromptOptions() : undefined,
    onApplied: (value) => {
      state.applied = value;
      errors.reset();
    },
    reportError: (error, ctx) => {
      state.promptContext = ctx;
      errors.report(error);
    },
  }));

  pi.registerCommand("system-prompt", { description: "open the system prompt workbench", handler: (_args, ctx) => open(ctx) });
  contributeSettings(pi, [{ id: "system-prompt", label: "system prompt", open, run: (_args, ctx) => open(ctx) }]);

  pi.on("agent_start", (_event, ctx) => {
    if (state.applied && state.contextToken && guard.isCurrent(state.contextToken)) {
      state.applied = { ...state.applied, prompt: ctx.getSystemPrompt() };
    }
  });

  pi.on("session_shutdown", async () => {
    if (local) Object.assign(local, { active: false, generation: local.generation + 1 });
    Object.assign(state, { context: undefined, contextToken: undefined, promptContext: undefined, applied: null });
    errors.reset();
    pipeline.reset();
    const pending = state.editor;
    state.editor = undefined;
    await pending?.then((panel) => panel.close(), () => {});
  });
}

export const subsystem: Subsystem = {
  id: "system-prompt",
  init: (runtime) => installSystemPrompt(runtime.pi, runtime.prompt, runtime.facts),
};
