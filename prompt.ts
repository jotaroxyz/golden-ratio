import type { BuildSystemPromptOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PROMPT_INPUTS = "golden-ratio:prompt-inputs";
export type PromptInputs = BuildSystemPromptOptions & { sections: Record<string, string> };

export function contributePromptInputs(pi: ExtensionAPI, contribute: (options: PromptInputs) => void): void {
  pi.events.on(PROMPT_INPUTS, (options) => { contribute(options as PromptInputs); });
}

export function collectPromptInputs(pi: ExtensionAPI, base: BuildSystemPromptOptions): PromptInputs {
  const options = structuredClone(base);
  const inputs: PromptInputs = { ...options, sections: options.sections ?? {} };
  pi.events.emit(PROMPT_INPUTS, inputs);
  return inputs;
}
