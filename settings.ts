import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export const SETTINGS = "golden-ratio:settings";

export interface SettingsItem {
  id: string;
  label: string;
  run?(args: string, ctx: ExtensionCommandContext): Promise<void>;
  getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
  open(ctx: ExtensionCommandContext): Promise<void>;
}

export function contributeSettings(pi: ExtensionAPI, items: SettingsItem[] | (() => SettingsItem[])): void {
  pi.events.on(SETTINGS, (entries) => {
    (entries as SettingsItem[]).push(...(typeof items === "function" ? items() : items));
  });
}
