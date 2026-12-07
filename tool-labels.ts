import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TOOL_LABELS = "golden-ratio:tool-labels";

export interface ToolLabel {
  name: string;
  detail: string;
}

export type ToolLabelProvider = (name: string, args: unknown) => ToolLabel | undefined;

export function contributeToolLabels(pi: ExtensionAPI, provider: ToolLabelProvider): void {
  pi.events.on(TOOL_LABELS, (providers) => { (providers as ToolLabelProvider[]).push(provider); });
}

export function collectToolLabels(pi: ExtensionAPI): ToolLabelProvider {
  const providers: ToolLabelProvider[] = [];
  pi.events.emit(TOOL_LABELS, providers);
  return (name, args) => {
    for (const provider of providers) {
      const label = provider(name, args);
      if (label) return label;
    }
    return undefined;
  };
}
