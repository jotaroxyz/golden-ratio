import { isDeepStrictEqual } from "node:util";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { collectPromptInputs } from "../prompt.ts";
import { contributeSettings } from "../settings.ts";
import { openBrowser } from "../web.ts";
import { loadActiveConfig, loadConfig, loadRevision, saveConfig } from "./config.ts";
import { compose } from "./engine.js";
import { capturePrompt } from "./host.ts";
import type { EditorState } from "./model.ts";
import { startEditor, type Editor } from "./server.ts";

function retainUpstream(current: unknown, base: unknown, incoming: unknown): unknown {
  if (isDeepStrictEqual(base, incoming)) return current;
  if (isDeepStrictEqual(current, base)) return incoming;
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  if (!record(current) || !record(base) || !record(incoming)) return current;
  const result = { ...current };
  for (const key of new Set([...Object.keys(base), ...Object.keys(incoming)])) {
    const value = retainUpstream(current[key], base[key], incoming[key]);
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

export default function systemPrompt(pi: ExtensionAPI): void {
  let context: ExtensionCommandContext | undefined;
  let upstream: { base?: BuildSystemPromptOptions; inputs: BuildSystemPromptOptions } | undefined;
  let runOptions: BuildSystemPromptOptions | undefined;
  let applied: EditorState["applied"] = null;
  let editor: Promise<Editor> | undefined;
  let stopped = false;
  const isStopped = () => stopped;

  async function liveSnapshot() {
    if (isStopped() || !context) throw new Error("system prompt session is closed");
    const base = structuredClone(context.getSystemPromptOptions());
    let retained = base;
    if (upstream) {
      upstream.base ??= structuredClone(base);
      retained = retainUpstream(base, upstream.base, upstream.inputs) as BuildSystemPromptOptions;
    }
    const options = collectPromptInputs(pi, { ...retained, selectedTools: pi.getActiveTools() });
    // an opaque override cannot be refreshed after its structured inputs change.
    if (upstream?.inputs.forceSystemPrompt !== undefined && !isDeepStrictEqual(options, upstream.inputs)) {
      options.forceSystemPrompt = base.forceSystemPrompt;
    }
    return capturePrompt(options, { model: context.model });
  }

  async function open(ctx: ExtensionCommandContext): Promise<void> {
    if (isStopped()) return;
    context = ctx;
    await liveSnapshot();
    if (isStopped()) return;
    try {
      const panel = await (editor ??= startEditor({
        state: async () => {
          const [document, snapshot] = await Promise.all([loadConfig(), liveSnapshot()]);
          return { ...document, snapshot, applied };
        },
        save: saveConfig, history: loadRevision,
      }).catch((error) => { editor = undefined; throw error; }));
      if (isStopped()) return;
      const opened = ctx.mode === "tui" && openBrowser(panel.url);
      if (ctx.hasUI) ctx.ui.notify(`${opened ? "system prompt opened" : "open"} · ${panel.url}`, "info");
      else pi.sendMessage({ customType: "system-prompt", content: panel.url, display: true });
    } catch (error) {
      if (!isStopped()) throw error;
    }
  }

  pi.registerCommand("system-prompt", { description: "open the system prompt workbench", handler: (_args, ctx) => open(ctx) });
  contributeSettings(pi, [{ id: "system-prompt", label: "system prompt", open, run: (_args, ctx) => open(ctx) }]);

  pi.on("before_agent_start", async (event, ctx) => {
    const inputs = structuredClone(event.systemPromptOptions);
    upstream = { base: context && structuredClone(context.getSystemPromptOptions()), inputs };
    runOptions = event.systemPromptOptions;
    const [{ config }, incoming] = await Promise.all([loadActiveConfig(), capturePrompt(inputs, { model: ctx.model })]);
    if (isStopped()) return;
    const profile = config.profiles.find((candidate) => candidate.id === config.active)!;
    const prompt = config.enabled ? compose(profile, incoming).prompt : event.systemPrompt;
    if (config.enabled) event.systemPromptOptions.forceSystemPrompt = prompt;
    applied = { at: new Date().toISOString(), profile: config.enabled ? profile.name : null, prompt };
  });

  pi.on("agent_start", (_event, ctx) => {
    if (applied) applied = { ...applied, prompt: ctx.getSystemPrompt() };
  });

  pi.on("context_with_system", (event) => {
    if (applied) applied = { ...applied, prompt: runOptions?.forceSystemPrompt ?? getCurrentSystemPrompt(event.messages) };
  });

  pi.on("session_shutdown", async () => {
    stopped = true;
    context = undefined;
    upstream = undefined;
    runOptions = undefined;
    await editor?.then((panel) => panel.close(), () => {});
    editor = undefined;
  });
}
