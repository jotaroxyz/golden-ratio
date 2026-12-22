import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usePromptPipeline, type PromptPipeline } from "../prompt.ts";
import type { SessionGuard, SessionIdentity } from "../session-facts.ts";
import { contributeSettings } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";
import { HttpError, openBrowser } from "../web.ts";
import { loadActiveConfigSync, loadConfig, loadRevision, saveConfig } from "./config.ts";
import { capturePrompt } from "./host.ts";
import { createPromptProfileAdapter } from "./profile.ts";
import type { EditorState } from "./model.ts";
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
    running: boolean;
    resetOnIdle: boolean;
    runRevision?: string;
  } = { applied: null, running: false, resetOnIdle: false };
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
  const requireLiveContext = (token: SessionIdentity): ExtensionCommandContext => {
    const live = liveContext(token);
    if (!live) throw new HttpError(410, "system prompt session is closed");
    return live;
  };
  const runActive = (): boolean => state.running && (state.context && typeof state.context.isIdle === "function" ? !state.context.isIdle() : true);

  async function liveSnapshot(token: SessionIdentity = guard.identity()) {
    const live = requireLiveContext(token);
    const inputs = pipeline.preview(live.getSystemPromptOptions());
    if (inputs.forceSystemPrompt !== undefined && state.runRevision !== undefined) {
      let currentRevision: string | undefined;
      try { currentRevision = loadActiveConfigSync().revision; } catch { /* invalid config is reported by the adapter */ }
      if (currentRevision !== undefined && currentRevision !== state.runRevision) delete inputs.forceSystemPrompt;
    }
    if (!guard.isCurrent(token) || !guard.isCurrent(state.contextToken)) throw new HttpError(410, "system prompt session is closed");
    const snapshot = await capturePrompt(inputs, { model: live.model });
    return {
      ...snapshot,
      toolSnippets: { ...(inputs.toolSnippets ?? {}) },
      toolGuidelines: Object.fromEntries(Object.entries(inputs.toolGuidelines ?? {}).map(([name, guidelines]) => [name, [...guidelines]])),
      promptGuidelines: [...(inputs.promptGuidelines ?? [])],
    };
  }

  function startEditorOnce(): Promise<Editor> {
    const pending = startEditor({
      state: async () => {
        const stateToken = guard.identity();
        const [document, snapshot] = await Promise.all([loadConfig(), liveSnapshot(stateToken)]);
        return { ...document, snapshot, applied: state.applied };
      },
      save: async (value) => {
        const token = guard.identity();
        requireLiveContext(token);
        const saved = await saveConfig(value);
        if (liveContext(token)) {
          if (runActive()) state.resetOnIdle = true;
          else {
            state.running = false;
            state.runRevision = undefined;
            state.resetOnIdle = false;
            pipeline.reset();
          }
        }
        return saved;
      },
      history: async (id) => {
        requireLiveContext(guard.identity());
        return loadRevision(id);
      },
      onClose: () => {
        if (state.editor === pending) state.editor = undefined;
      },
    }).catch((error) => {
      if (state.editor === pending) state.editor = undefined;
      throw error;
    });
    state.editor = pending;
    return pending;
  }

  async function open(ctx: ExtensionCommandContext): Promise<void> {
    const token = guard.identity();
    if (!guard.isCurrent(token)) return;
    Object.assign(state, { context: ctx, contextToken: token });
    try {
      if (!liveContext(token)) return;
      const panel = await (state.editor ?? startEditorOnce());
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

  pi.on("before_agent_start", () => {
    state.running = true;
    try { state.runRevision = loadActiveConfigSync().revision; } catch { state.runRevision = undefined; }
  });

  pi.on("agent_start", () => {
    state.running = true;
  });

  pi.on("agent_settled", () => {
    state.running = false;
    state.runRevision = undefined;
    if (state.resetOnIdle) {
      state.resetOnIdle = false;
      pipeline.reset();
    }
  });

  pi.on("session_tree", () => {
    const identity = guard.identity();
    if (state.context && state.contextToken && identity.key !== state.contextToken.key) {
      state.context = undefined;
      state.contextToken = undefined;
      const panel = state.editor;
      state.editor = undefined;
      void panel?.then((editor) => editor.close(), () => {}).catch(() => undefined);
    } else if (state.context) {
      state.contextToken = identity;
    }
    state.running = false;
    state.runRevision = undefined;
    state.resetOnIdle = false;
    pipeline.reset();
  });

  pi.on("session_shutdown", async () => {
    if (local) Object.assign(local, { active: false, generation: local.generation + 1 });
    Object.assign(state, { context: undefined, contextToken: undefined, promptContext: undefined, applied: null, running: false, resetOnIdle: false, runRevision: undefined });
    errors.reset();
    pipeline.reset();
    const pending = state.editor;
    state.editor = undefined;
    await pending?.then((panel) => panel.close(), () => {}).catch(() => undefined);
  });
}

export const subsystem: Subsystem = {
  id: "system-prompt",
  init: (runtime) => installSystemPrompt(runtime.pi, runtime.prompt, runtime.facts),
};
