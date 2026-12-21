import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contributeToolLabels, type ToolLabel, type ToolLabelProvider } from "../tool-labels.ts";
import { createRegistry } from "../registry.ts";
import { summarizeShellEdit, type ShellEditSummary } from "./shell-edits.ts";
import { singleLine } from "../tui/text.ts";

export const SHELL_RECEIPTS = "golden-ratio:shell-receipts";

/** Structured shell-edit receipt inferred by QOL; presentation layers own styling and expansion. */
export interface ShellEditReceipt {
  readonly kind: "edit";
  readonly tool: string;
  readonly path?: string;
  readonly added?: number;
  readonly removed?: number;
}

export type ShellReceiptProvider = (name: string, args: unknown) => ShellEditReceipt | undefined;

const shellReceipts = createRegistry<ShellReceiptProvider>(SHELL_RECEIPTS);

export function contributeShellReceipts(pi: ExtensionAPI, provider: ShellReceiptProvider): void {
  shellReceipts.contribute(pi, [provider]);
}

export function collectShellReceipts(pi: ExtensionAPI): ShellReceiptProvider {
  const providers = shellReceipts.collect(pi);
  return (name, args) => {
    for (const provider of providers) {
      const receipt = provider(name, args);
      if (receipt) return receipt;
    }
    return undefined;
  };
}

const isShell = (name: string) => name === "bash" || name === "powershell";

function labelFor(receipt: ShellEditReceipt): ToolLabel {
  const counts = [
    receipt.added === undefined ? "" : `+${receipt.added}`,
    receipt.removed === undefined ? "" : `-${receipt.removed}`,
  ].filter(Boolean).join(" ");
  const path = singleLine(receipt.path ?? "");
  return { name: "edit", detail: [path, counts ? `≈ ${counts}` : "", `· via ${receipt.tool}`].filter(Boolean).join(" ") };
}

export function registerShellEditCounts(pi: ExtensionAPI, enabled: () => boolean): void {
  const cache = new WeakMap<object, { command: string; receipt: ShellEditReceipt | undefined; label: ToolLabel | undefined }>();
  const resolve = (name: string, args: unknown) => {
    if (!enabled() || !isShell(name) || !args || typeof args !== "object") return undefined;
    const command: unknown = Reflect.get(args, "command");
    if (typeof command !== "string") return undefined;
    const previous = cache.get(args);
    if (previous?.command === command) return previous;
    let summary: ShellEditSummary | undefined;
    try {
      summary = summarizeShellEdit(command);
    } catch {
      summary = undefined;
    }
    const receipt: ShellEditReceipt | undefined = summary
      ? { kind: "edit", tool: name, path: summary.path, added: summary.added, removed: summary.removed }
      : undefined;
    const entry = { command, receipt, label: receipt ? labelFor(receipt) : undefined };
    cache.set(args, entry);
    return entry;
  };
  const receiptFor: ShellReceiptProvider = (name, args) => resolve(name, args)?.receipt;
  contributeShellReceipts(pi, receiptFor);
  const labels: ToolLabelProvider = (name, args) => resolve(name, args)?.label;
  contributeToolLabels(pi, labels);
}
