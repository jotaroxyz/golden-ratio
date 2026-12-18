import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRegistry } from "./registry.ts";

export const TOOL_LABELS = "golden-ratio:tool-labels";

export interface ToolLabel {
  name: string;
  detail: string;
}

export type ToolLabelProvider = (name: string, args: unknown) => ToolLabel | undefined;

const toolLabels = createRegistry<ToolLabelProvider>(TOOL_LABELS);

export function contributeToolLabels(pi: ExtensionAPI, provider: ToolLabelProvider): void {
  toolLabels.contribute(pi, [provider]);
}

export function collectToolLabels(pi: ExtensionAPI): ToolLabelProvider {
  const providers = toolLabels.collect(pi);
  return (name, args) => {
    for (const provider of providers) {
      const label = provider(name, args);
      if (label) return label;
    }
    return undefined;
  };
}
