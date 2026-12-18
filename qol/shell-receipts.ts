import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { contributeToolLabels, type ToolLabel, type ToolLabelProvider } from "../tool-labels.ts";
import { summarizeShellEdit } from "./shell-edits.ts";
import { singleLine } from "../tui/text.ts";

class ShellCall extends Container {
  native?: Component;
}

const isShell = (name: string) => name === "bash" || name === "powershell";

export function registerShellEditCounts(pi: ExtensionAPI, enabled: () => boolean): void {
  const cache = new WeakMap<object, { command: string; label: ToolLabel | undefined }>();
  const labelFor: ToolLabelProvider = (name, args) => {
    if (!enabled() || !isShell(name) || !args || typeof args !== "object") return undefined;
    const command: unknown = Reflect.get(args, "command");
    if (typeof command !== "string") return undefined;
    const previous = cache.get(args);
    if (previous?.command === command) return previous.label;
    const summary = summarizeShellEdit(command);
    let label: ToolLabel | undefined;
    if (summary) {
      const counts = [
        summary.added === undefined ? "" : `+${summary.added}`,
        summary.removed === undefined ? "" : `-${summary.removed}`,
      ].filter(Boolean).join(" ");
      const path = singleLine(summary.path ?? "");
      label = { name: "edit", detail: [path, counts ? `≈ ${counts}` : "", `· via ${name}`].filter(Boolean).join(" ") };
    }
    cache.set(args, { command, label });
    return label;
  };
  contributeToolLabels(pi, labelFor);

  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    if (!isShell(name)) return downstream;
    return {
      ...downstream,
      renderCall(args: unknown, theme, context) {
        const component = context.lastComponent instanceof ShellCall ? context.lastComponent : new ShellCall();
        component.native = downstream?.renderCall?.(args, theme, { ...context, lastComponent: component.native });
        const label = context.argsComplete && !context.expanded ? labelFor(name, args) : undefined;
        component.clear();
        if (label) {
          const glyph = context.isError ? theme.fg("error", "×")
            : context.isPartial ? theme.fg("dim", "·") : theme.fg("success", "✓");
          component.addChild(new Text(`${glyph} ${theme.fg("toolTitle", theme.bold(label.name))} ${theme.fg("dim", label.detail)}`, 0, 0));
        } else component.addChild(component.native ?? new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0));
        return component;
      },
    };
  });
}
