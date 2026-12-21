import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";

export default function settings(pi: ExtensionAPI): void {
  function entries(): SettingsItem[] {
    const items: SettingsItem[] = [];
    pi.events.emit(SETTINGS, items);
    return items;
  }
  async function openMenu(ctx: ExtensionCommandContext, group?: string): Promise<void> {
    while (ctx.hasUI) {
      const options = new Map<string, SettingsItem | string>();
      for (const item of entries()) {
        const section = item.id.split(".")[0]!;
        if (!group && item.id.includes(".")) options.set(section, section);
        else if (!group || section === group) options.set(item.label, item);
      }
      const choice = await ctx.ui.select(group ? `golden-ratio › ${group}` : "golden-ratio", [...options.keys()]);
      const item = choice === undefined ? undefined : options.get(choice);
      if (item === undefined) return;
      if (typeof item === "string") await openMenu(ctx, item);
      else {
        await item.open(ctx);
        if (!group) return;
      }
    }
  }
  async function handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const [id, ...rest] = args.trim().split(/\s+/);
    try {
      if (id) {
        const item = entries().find((entry) => entry.id === id);
        const direct = rest.join(" ");
        if (!item) ctx.ui.notify(`unknown golden-ratio action: ${id}`, "warning");
        else if (item.run) await item.run(direct, ctx);
        else if (direct) ctx.ui.notify(`golden-ratio action ${id} does not accept arguments`, "warning");
        else await item.open(ctx);
      } else if (ctx.hasUI) await openMenu(ctx);
    } catch (error) {
      ctx.ui.notify(String(error), "error");
    }
  }
  function getArgumentCompletions(prefix: string) {
    const match = /^(\S+)\s+(.*)$/.exec(prefix);
    const items = entries();
    if (match) {
      return items.find((item) => item.id === match[1])?.getArgumentCompletions?.(match[2]!)
        ?.map((item) => ({ ...item, value: `${match[1]} ${item.value}` })) ?? null;
    }
    const matches = items.filter((item) => item.id.startsWith(prefix)).map((item) => ({ value: item.id, label: item.id }));
    return matches.length ? matches : null;
  }
  for (const name of ["golden-ratio", "gr"]) pi.registerCommand(name, { description: "golden-ratio settings", handler, getArgumentCompletions });
}

export const subsystem: Subsystem = { id: "settings", init: (runtime) => settings(runtime.pi) };
