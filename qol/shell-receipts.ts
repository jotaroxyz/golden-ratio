import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text, replaceControlCharacters, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { contributeToolLabels, type ToolLabel, type ToolLabelProvider } from "../tool-labels.ts";
import { summarizeShellEdit } from "./shell-edits.ts";

class ShellCall extends Container {
  native?: Component;
}

export function registerShellEditCounts(pi: ExtensionAPI, enabled: () => boolean): void {
  const cache = new WeakMap<object, { command: string; label: ToolLabel | undefined }>();
  const labelFor: ToolLabelProvider = (name, args) => {
    if (!enabled() || (name !== "bash" && name !== "powershell") || !args || typeof args !== "object") return undefined;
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
      const path = replaceControlCharacters(stripTerminalSequences(summary.path ?? ""))
        .replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
      label = { name: "edit", detail: [path, counts ? `≈ ${counts}` : "", `· via ${name}`].filter(Boolean).join(" ") };
    }
    cache.set(args, { command, label });
    return label;
  };
  contributeToolLabels(pi, labelFor);

  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    if (name !== "bash" && name !== "powershell") return downstream;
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
