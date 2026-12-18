import { isDeepStrictEqual } from "node:util";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { collectPromptInputs } from "../prompt.ts";
import { contributeSettings } from "../settings.ts";
import { openBrowser } from "../web.ts";
import { loadActiveConfig, loadConfig, loadRevision, saveConfig } from "./config.ts";
import { compose } from "./engine.js";
import { isRecord, sameTools } from "../util.ts";
import { capturePrompt } from "./host.ts";
import type { EditorState, PromptConfig } from "./model.ts";
import { startEditor, type Editor } from "./server.ts";

function retainUpstream(current: unknown, base: unknown, incoming: unknown): unknown {
  if (isDeepStrictEqual(base, incoming)) return current;
  if (isDeepStrictEqual(current, base)) return incoming;
  if (!isRecord(current) || !isRecord(base) || !isRecord(incoming)) return current;
  const result = { ...current };
  for (const key of new Set([...Object.keys(base), ...Object.keys(incoming)])) {
    const value = retainUpstream(current[key], base[key], incoming[key]);
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

interface RunState {
  context?: ExtensionCommandContext;
  upstream?: { base?: BuildSystemPromptOptions; inputs: BuildSystemPromptOptions };
  options?: BuildSystemPromptOptions;
  ownPrompt?: string;
  applied: EditorState["applied"];
}

export default function systemPrompt(pi: ExtensionAPI): void {
  let run: RunState = { applied: null };
  let editor: Promise<Editor> | undefined;
  let stopped = false;
  const isStopped = () => stopped;
  const disabledToolsOf = (config: PromptConfig) => {
    if (!config.enabled) return [];
    return config.profiles.find((profile) => profile.id === config.active)!.disabledTools;
  };

  async function liveSnapshot(config?: PromptConfig) {
    if (isStopped() || !run.context) throw new Error("system prompt session is closed");
    const model = run.context.model;
    const base = structuredClone(run.context.getSystemPromptOptions());
    let retained = base;
    if (run.upstream) {
      run.upstream.base ??= structuredClone(base);
      retained = retainUpstream(base, run.upstream.base, run.upstream.inputs) as BuildSystemPromptOptions;
    }
    // The base options survive profile filtering, so they carry tools the last run disabled.
    const selectedTools = [...new Set([...(base.selectedTools ?? []), ...pi.getActiveTools()])];
    const options = collectPromptInputs(pi, { ...retained, selectedTools });
    // an opaque override cannot be refreshed after its structured inputs change.
    if (run.upstream?.inputs.forceSystemPrompt !== undefined && !isDeepStrictEqual(options, run.upstream.inputs)) {
      options.forceSystemPrompt = base.forceSystemPrompt;
    }
    const disabled = new Set(disabledToolsOf(config ?? (await loadActiveConfig()).config));
    if (disabled.size) options.selectedTools = (options.selectedTools ?? []).filter((name) => !disabled.has(name));
    return capturePrompt(options, { model });
  }

  async function open(ctx: ExtensionCommandContext): Promise<void> {
    if (isStopped()) return;
    run.context = ctx;
    await liveSnapshot();
    if (isStopped()) return;
    try {
      const panel = await (editor ??= startEditor({
        state: async () => {
          const document = await loadConfig();
          const snapshot = await liveSnapshot(document.config);
          return { ...document, snapshot, applied: run.applied };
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

  pi.on("before_agent_start", async (event) => {
    // Keep the live options object: later handlers mutate the same sections, and composition must see them.
    run.options = event.systemPromptOptions;
    run.ownPrompt = undefined;
    run.upstream = { base: run.context && structuredClone(run.context.getSystemPromptOptions()), inputs: structuredClone(event.systemPromptOptions) };
    const disabled = new Set(disabledToolsOf((await loadActiveConfig()).config));
    if (isStopped()) return;
    const desired = event.systemPromptOptions.selectedTools;
    const effective = desired.filter((name) => !disabled.has(name));
    if (!sameTools(effective, desired)) {
      // Editing the run options filters the request without replacing the session's base tool set,
      // so clearing the profile restores the disabled tools.
      event.systemPromptOptions.selectedTools = effective;
    } else if (!sameTools(effective, pi.getActiveTools())) {
      pi.setActiveTools([...effective]);
    }
  });

  pi.on("context_with_system", async (event, ctx) => {
    if (isStopped()) return;
    const options = run.options ?? (run.context ? run.context.getSystemPromptOptions() : undefined);
    if (!options) return;
    // Our own force from a previous turn in the same run is not an upstream override.
    const externalForce = options.forceSystemPrompt !== undefined && options.forceSystemPrompt !== run.ownPrompt ? options.forceSystemPrompt : undefined;
    const [snapshot, { config }] = await Promise.all([
      // A full prompt returned by another handler is opaque; sections are otherwise rendered from the final options.
      capturePrompt(externalForce === undefined ? { ...options, forceSystemPrompt: undefined } : options, { model: ctx.model }, externalForce === undefined ? undefined : { upstream: externalForce }),
      loadActiveConfig(),
    ]);
    if (isStopped()) return;
    // The next preview must start from what this request actually used, not from a pre-handler reconstruction.
    if (run.context) run.upstream = { base: structuredClone(run.context.getSystemPromptOptions()), inputs: structuredClone(options) };
    const profile = config.profiles.find((candidate) => candidate.id === config.active)!;
    if (config.enabled) {
      const prompt = compose(profile, snapshot).prompt;
      // The forced projection runs after this handler and reads this same run-options object.
      run.ownPrompt = prompt;
      options.forceSystemPrompt = prompt;
      run.applied = { at: new Date().toISOString(), profile: profile.name, prompt };
    } else {
      run.applied = { at: new Date().toISOString(), profile: null, prompt: externalForce ?? getCurrentSystemPrompt(event.messages) };
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (run.applied) run.applied = { ...run.applied, prompt: ctx.getSystemPrompt() };
  });

  pi.on("session_shutdown", async () => {
    stopped = true;
    run = { applied: null };
    await editor?.then((panel) => panel.close(), () => {});
    editor = undefined;
  });
}
