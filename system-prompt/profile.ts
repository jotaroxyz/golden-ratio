import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProfileAdapter } from "../prompt.ts";
import type { SessionGuard } from "../session-facts.ts";
import { loadActiveConfigSync } from "./config.ts";
import { compose } from "./engine.js";
import { capturePrompt } from "./host.ts";
import type { EditorState, PromptConfig } from "./model.ts";

export const disabledToolsOf = (config: PromptConfig): string[] => !config.enabled ? [] : config.profiles.find((profile) => profile.id === config.active)!.disabledTools;

export interface PromptProfileAdapterOptions {
  /** When present, work started for an older session is discarded after each await. */
  guard?: SessionGuard;
  baseOptions?(): BuildSystemPromptOptions | undefined;
  onApplied?(applied: NonNullable<EditorState["applied"]>): void;
  reportError?(error: unknown, ctx?: ExtensionContext): void;
}

/**
 * The active system-prompt profile as a prompt-pipeline stage. Shared by the main
 * session and delegated child sessions so both apply the same disabled tools and
 * prompt composition.
 */
export function createPromptProfileAdapter(options: PromptProfileAdapterOptions = {}): ProfileAdapter {
  const live = (token: ReturnType<SessionGuard["identity"]> | undefined) => options.guard === undefined || options.guard.isCurrent(token);
  const activeConfig = (ctx: ExtensionContext) => {
    try {
      return loadActiveConfigSync().config;
    } catch (error) {
      return void options.reportError?.(error, ctx);
    }
  };
  return {
    load: (ctx) => {
      const token = options.guard?.identity();
      if (!live(token) || !ctx) return undefined;
      const config = activeConfig(ctx);
      return config && live(token) ? { disabledTools: disabledToolsOf(config) } : undefined;
    },
    baseOptions: () => options.baseOptions?.(),
    finalize: async ({ options: inputs, externalForce, ctx, messages }) => {
      const token = options.guard?.identity();
      if (!live(token)) return undefined;
      const config = activeConfig(ctx);
      if (!config || !live(token)) return undefined;
      const disabled = disabledToolsOf(config);
      const profile = config.profiles.find((candidate) => candidate.id === config.active)!;
      const hiddenTools = disabled.length ? [...new Set([...(inputs.hiddenTools ?? []), ...disabled])] : inputs.hiddenTools;
      const masked = hiddenTools === inputs.hiddenTools ? inputs : { ...inputs, hiddenTools };
      // A full prompt returned by another handler is opaque; sections are otherwise rendered from the final options.
      const snapshot = await capturePrompt(externalForce === undefined ? { ...masked, forceSystemPrompt: undefined } : masked, { model: ctx.model },
        externalForce === undefined ? undefined : { upstream: externalForce });
      if (!live(token)) return undefined;
      if (config.enabled) {
        const prompt = compose(profile, snapshot).prompt;
        options.onApplied?.({ at: new Date().toISOString(), profile: profile.name, prompt });
        return { forcePrompt: prompt, disabledTools: disabled };
      }
      options.onApplied?.({ at: new Date().toISOString(), profile: null, prompt: externalForce ?? getCurrentSystemPrompt(messages) });
      return { disabledTools: disabled };
    },
  };
}
