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

export interface ToggleSettingOptions {
  id: string;
  label(on: boolean): string;
  get(): boolean;
  set(enabled: boolean, ctx: ExtensionCommandContext): Promise<void>;
}

/** Shared on/off action: interactive open toggles, direct run accepts on/off or toggles, both complete. */
export function toggleSetting(options: ToggleSettingOptions): SettingsItem {
  const choose = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const value = args.trim().toLowerCase();
    const enabled = value === "on" ? true : value === "off" ? false : !options.get();
    await options.set(enabled, ctx);
  };
  return {
    id: options.id,
    label: options.label(options.get()),
    open: (ctx) => choose("", ctx),
    run: (args, ctx) => choose(args, ctx),
    getArgumentCompletions: (prefix) => {
      const lower = prefix.trim().toLowerCase();
      const choices = ["on", "off"].filter((value) => value.startsWith(lower));
      return choices.length ? choices.map((value) => ({ value, label: value })) : null;
    },
  };
}
