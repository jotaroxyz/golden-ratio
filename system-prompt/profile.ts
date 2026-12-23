import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProfileAdapter, ProfilePromptInput } from "../prompt.ts";
import type { SessionGuard } from "../session-facts.ts";
import { loadActiveConfigSync } from "./config.ts";
import { compose } from "./engine.js";
import { capturePrompt, normalizeNewlines } from "./host.ts";
import type { EditorState, PromptConfig } from "./model.ts";

export const disabledToolsOf = (config: PromptConfig): string[] => !config.enabled ? [] : config.profiles.find((profile) => profile.id === config.active)!.disabledTools;

export interface PromptProfileAdapterOptions {
  /** When present, work started for an older session is discarded after each await. */
  guard?: SessionGuard;
  baseOptions?(ctx?: ExtensionContext): BuildSystemPromptOptions | undefined;
  onApplied?(applied: NonNullable<EditorState["applied"]>): void;
  reportError?(error: unknown, ctx?: ExtensionContext): void;
}

interface ProfileRunSnapshot extends ProfilePromptInput {
  config?: PromptConfig;
  token: ReturnType<SessionGuard["identity"]> | undefined;
  fallback?: boolean;
}

/**
 * The active system-prompt profile as a prompt-pipeline stage. Shared by the main
 * session and delegated child sessions so both apply the same disabled tools and
 * prompt composition.
 */
export function createPromptProfileAdapter(options: PromptProfileAdapterOptions = {}): ProfileAdapter {
  const live = (token: ReturnType<SessionGuard["identity"]> | undefined) => options.guard === undefined || options.guard.isCurrent(token);
  return {
    load: (ctx) => {
      const token = options.guard?.identity();
      if (!live(token) || !ctx) return undefined;
      let config: PromptConfig;
      try {
        config = loadActiveConfigSync().config;
      } catch (error) {
        options.reportError?.(error, ctx);
        if (!live(token)) return undefined;
        const fallback: ProfileRunSnapshot = { disabledTools: [], token, fallback: true };
        return fallback;
      }
      if (!live(token)) return undefined;
      const snapshot = structuredClone(config);
      const profile: ProfileRunSnapshot = { disabledTools: disabledToolsOf(snapshot), config: snapshot, token };
      return profile;
    },
    baseOptions: (ctx) => options.baseOptions?.(ctx),
    finalize: async ({ options: inputs, externalForce, ctx, messages, profile }) => {
      const snapshot = profile as ProfileRunSnapshot | undefined;
      if (!snapshot || !live(snapshot.token)) return undefined;
      const forced = externalForce === undefined ? undefined : normalizeNewlines(externalForce);
      if (snapshot.fallback || !snapshot.config) {
        let prompt = forced;
        if (prompt === undefined) {
          try {
            prompt = (await capturePrompt({ ...inputs, forceSystemPrompt: undefined }, { model: ctx.model })).defaultPrompt;
          } catch {
            prompt = getCurrentSystemPrompt(messages);
          }
        }
        if (!live(snapshot.token)) return undefined;
        options.onApplied?.({ at: new Date().toISOString(), profile: null, prompt });
        return { disabledTools: [] };
      }
      const config = snapshot.config;
      const disabled = disabledToolsOf(config);
      if (!config.enabled) {
        options.onApplied?.({ at: new Date().toISOString(), profile: null, prompt: forced ?? getCurrentSystemPrompt(messages) });
        return { disabledTools: disabled };
      }
      const active = config.profiles.find((candidate) => candidate.id === config.active)!;
      const hiddenTools = disabled.length ? [...new Set([...(inputs.hiddenTools ?? []), ...disabled])] : inputs.hiddenTools;
      const masked = hiddenTools === inputs.hiddenTools ? inputs : { ...inputs, hiddenTools };
      // A full prompt returned by another handler is opaque; sections are otherwise rendered from the final options.
      const captured = await capturePrompt(forced === undefined ? { ...masked, forceSystemPrompt: undefined } : masked, { model: ctx.model },
        forced === undefined ? undefined : { upstream: forced });
      if (!live(snapshot.token)) return undefined;
      const prompt = compose(active, captured).prompt;
      options.onApplied?.({ at: new Date().toISOString(), profile: active.name, prompt });
      return { forcePrompt: prompt, disabledTools: disabled };
    },
  };
}
