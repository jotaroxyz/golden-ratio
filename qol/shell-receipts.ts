import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contributeToolLabels, type ToolLabel } from "../tool-labels.ts";
import { createRegistry } from "../registry.ts";
import { summarizeShellEdit, type ShellEditSummary } from "./shell-edits.ts";
import { shellCommandArgument } from "./shell-args.ts";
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
  };
}

export function registerShellEditCounts(pi: ExtensionAPI, enabled: () => boolean): void {
  const cache = new WeakMap<object, readonly [command: string, receipt: ShellEditReceipt | undefined]>();
  const resolve = (name: string, args: unknown): ShellEditReceipt | undefined => {
    if (!enabled() || (name !== "bash" && name !== "powershell") || !args || typeof args !== "object") return undefined;
    const command = shellCommandArgument(args);
    if (command === undefined) return undefined;
    const previous = cache.get(args);
    if (previous?.[0] === command) return previous[1];

    let summary: ShellEditSummary | undefined;
    try { summary = summarizeShellEdit(command); } catch {}
    const receipt: ShellEditReceipt | undefined = summary
      ? { kind: "edit", tool: name, path: summary.path, added: summary.added, removed: summary.removed } : undefined;
    cache.set(args, [command, receipt]);
    return receipt;
  };

  contributeShellReceipts(pi, resolve);
  contributeToolLabels(pi, (name, args): ToolLabel | undefined => {
    const receipt = resolve(name, args);
    if (!receipt) return undefined;
    const counts = [
      receipt.added === undefined ? "" : `+${receipt.added}`,
      receipt.removed === undefined ? "" : `-${receipt.removed}`,
    ].filter(Boolean).join(" ");
    return {
      name: "edit",
      detail: [singleLine(receipt.path ?? ""), counts ? `≈ ${counts}` : "", `· via ${receipt.tool}`].filter(Boolean).join(" "),
    };
  });
}
