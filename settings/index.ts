import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import type { Subsystem } from "../subsystems.ts";

function contextAlive(ctx: ExtensionCommandContext): boolean {
  try {
    void ctx.hasUI;
    void ctx.mode;
    return true;
  } catch {
    return false;
  }
}

function canUseUI(ctx: ExtensionCommandContext): boolean {
  try {
    return ctx.hasUI;
  } catch {
    return false;
  }
}

function isStaleContextError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /stale[^.]*(?:ctx|context)|ctx[^.]*stale|stale after session replacement|Do not use a captured pi or command ctx/i.test(message);
}

function notify(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error"): void {
  if (!contextAlive(ctx)) return;
  try {
    ctx.ui.notify(message, type);
  } catch {}
}

const groupOf = (item: SettingsItem): string | undefined => {
  const dot = item.id.indexOf(".");
  return dot > 0 ? item.id.slice(0, dot) : undefined;
};

function groupsOf(items: readonly SettingsItem[]): string[] {
  const groups: string[] = [];
  for (const item of items) {
    const group = groupOf(item);
    if (group && !groups.includes(group)) groups.push(group);
  }
  return groups;
}

export default function settings(pi: ExtensionAPI): void {
  function entries(): SettingsItem[] {
    const items: SettingsItem[] = [];
    pi.events.emit(SETTINGS, items);
    return items;
  }
  async function openMenu(ctx: ExtensionCommandContext, group?: string): Promise<void> {
    while (canUseUI(ctx)) {
      const options = new Map<string, SettingsItem | string>();
      const items = entries();
      for (const item of items) {
        const section = groupOf(item);
        if (!group && section) options.set(section, section);
        else if (!group || section === group) options.set(item.label, item);
      }
      const choice = await ctx.ui.select(group ? `golden-ratio › ${group}` : "golden-ratio", [...options.keys()]);
      const item = choice === undefined ? undefined : options.get(choice);
      if (item === undefined) return;
      if (typeof item === "string") await openMenu(ctx, item);
      else {
        await item.open(ctx);
        if (!contextAlive(ctx) || !group) return;
      }
    }
  }
  async function handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const [id, ...rest] = args.trim().split(/\s+/);
    try {
      if (id) {
        const items = entries();
        const direct = rest.join(" ");
        const item = items.find((entry) => entry.id === id);
        if (item) {
          if (item.run) await item.run(direct, ctx);
          else if (direct) notify(ctx, `golden-ratio action ${id} does not accept arguments`, "warning");
          else await item.open(ctx);
        } else if (groupsOf(items).includes(id)) {
          if (direct) notify(ctx, `golden-ratio group ${id} does not accept arguments`, "warning");
          else if (canUseUI(ctx)) await openMenu(ctx, id);
        } else {
          notify(ctx, `unknown golden-ratio action: ${id}`, "warning");
        }
      } else if (canUseUI(ctx)) await openMenu(ctx);
    } catch (error) {
      if (isStaleContextError(error)) return;
      if (!contextAlive(ctx)) throw error;
      notify(ctx, String(error), "error");
    }
  }
  function getArgumentCompletions(prefix: string) {
    const match = /^(\S+)\s+(.*)$/.exec(prefix);
    const items = entries();
    if (match) {
      return items.find((item) => item.id === match[1])?.getArgumentCompletions?.(match[2]!)
        ?.map((item) => ({ ...item, value: `${match[1]} ${item.value}` })) ?? null;
    }
    const candidates = [
      ...groupsOf(items).map((group) => ({ value: group, label: group })),
      ...items.map((item) => ({ value: item.id, label: item.id })),
    ];
    const seen = new Set<string>();
    const matches = candidates.filter((candidate) => {
      if (!candidate.value.startsWith(prefix) || seen.has(candidate.value)) return false;
      seen.add(candidate.value);
      return true;
    });
    return matches.length ? matches : null;
  }
  for (const name of ["golden-ratio", "gr"]) pi.registerCommand(name, { description: "golden-ratio settings", handler, getArgumentCompletions });
}

export const subsystem: Subsystem = { id: "settings", init: (runtime) => settings(runtime.pi) };
