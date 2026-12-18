import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRegistry } from "./registry.ts";

export const SETTINGS = "golden-ratio:settings";

export interface SettingsItem {
  id: string;
  label: string;
  run?(args: string, ctx: ExtensionCommandContext): Promise<void>;
  getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
  open(ctx: ExtensionCommandContext): Promise<void>;
}

const settingsRegistry = createRegistry<SettingsItem>(SETTINGS);

export function contributeSettings(pi: ExtensionAPI, items: SettingsItem[] | (() => SettingsItem[])): void {
  settingsRegistry.contribute(pi, items);
}
