import type { BuildSystemPromptOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PROMPT_INPUTS = "golden-ratio:prompt-inputs";
export type PromptInputs = BuildSystemPromptOptions & { sections: Record<string, string> };

export function contributePromptInputs(pi: ExtensionAPI, contribute: (options: PromptInputs) => void): void {
  pi.events.on(PROMPT_INPUTS, (options) => { contribute(options as PromptInputs); });
}

/** Apply every registered input contributor to a live options object the host is about to render. */
export function applyPromptInputs(pi: ExtensionAPI, options: BuildSystemPromptOptions): PromptInputs {
  const live = options as BuildSystemPromptOptions & { sections?: Record<string, string> };
  live.sections ??= {};
  const inputs = live as PromptInputs;
  pi.events.emit(PROMPT_INPUTS, inputs);
  return inputs;
}

/** Build an isolated preview/editor view from the same contributors without touching live options. */
export function collectPromptInputs(pi: ExtensionAPI, base: BuildSystemPromptOptions): PromptInputs {
  return applyPromptInputs(pi, structuredClone(base));
}
