import {
  copyToClipboard,
  TreeSelectorComponent,
  type ExtensionContext,
  type KeybindingsManager,
  type SessionTreeNode,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { patchCopyCommand } from "../host.ts";
import { isMessageEntry } from "../session.ts";
import { isRecord } from "../util.ts";

export type CopyableRole = "user" | "assistant";

export interface CopyableMessage {
  role: CopyableRole;
  text: string;
}

const IGNORED_KEYS = [
  "app.tree.filter.default",
  "app.tree.filter.noTools",
  "app.tree.filter.userOnly",
  "app.tree.filter.labeledOnly",
  "app.tree.filter.all",
  "app.tree.filter.cycleForward",
  "app.tree.filter.cycleBackward",
  "app.tree.foldOrUp",
  "app.tree.unfoldOrDown",
  "app.tree.editLabel",
  "app.tree.toggleLabelTimestamp",
] as const;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function copyableMessageOf(entry: { role?: unknown; content?: unknown }): CopyableMessage | undefined {
  if (entry.role !== "user" && entry.role !== "assistant") return undefined;
  const text = messageText(entry.content);
  return text.trim() ? { role: entry.role, text } : undefined;
}

export function copyableMessages(entries: Iterable<unknown>): CopyableMessage[] {
  const messages: CopyableMessage[] = [];
  for (const entry of entries) {
    if (!isMessageEntry(entry)) continue;
    const message = copyableMessageOf(entry.message);
    if (message !== undefined) messages.push(message);
  }
  return messages;
}

export function copyableBranch(entries: Iterable<unknown>): {
  tree: SessionTreeNode[];
  messages: Map<string, CopyableMessage>;
} {
  const messages = new Map<string, CopyableMessage>();
  let root: SessionTreeNode | undefined;
  let tail: SessionTreeNode | undefined;
  let parentId: string | null = null;
  for (const entry of entries) {
    if (!isMessageEntry(entry)) continue;
    const message = copyableMessageOf(entry.message);
    if (message === undefined) continue;
    const kept: SessionTreeNode = { entry: { ...entry, parentId }, children: [] };
    messages.set(entry.id, message);
    if (tail) tail.children = [kept];
    else root = kept;
    tail = kept;
    parentId = entry.id;
  }
  return { tree: root ? [root] : [], messages };
}

function keyLabel(keys: KeybindingsManager, binding: "tui.select.up" | "tui.select.down" | "tui.editor.cursorLeft" | "tui.editor.cursorRight" | "tui.select.confirm" | "tui.select.cancel"): string {
  return (keys.getKeys(binding)[0] ?? "")
    .replace(/\bpageUp\b/g, "pgup")
    .replace(/\bpageDown\b/g, "pgdn")
    .replace(/\bup\b/g, "↑")
    .replace(/\bdown\b/g, "↓")
    .replace(/\bleft\b/g, "←")
    .replace(/\bright\b/g, "→")
    .replace(/\bescape\b/g, "esc");
}

class CopyMessageSelector extends TreeSelectorComponent {
  constructor(
    tree: SessionTreeNode[],
    currentLeafId: string | null,
    terminalHeight: number,
    private keys: KeybindingsManager,
    theme: Theme,
    onSelect: (entryId: string) => void,
    onCancel: () => void,
  ) {
    super(tree, currentLeafId, terminalHeight, onSelect, onCancel);
    const help = `  ${keyLabel(keys, "tui.select.up")}/${keyLabel(keys, "tui.select.down")} move · `
      + `${keyLabel(keys, "tui.editor.cursorLeft")}/${keyLabel(keys, "tui.editor.cursorRight")} page · `
      + `${keyLabel(keys, "tui.select.confirm")} copy · ${keyLabel(keys, "tui.select.cancel")} cancel`;
    this.children[2] = new Text(theme.bold("  Copy Message"), 1, 0);
    this.children[3] = new Text(theme.fg("muted", help), 1, 0);
  }

  override handleInput(data: string): void {
    if (IGNORED_KEYS.some((key) => this.keys.matches(data, key))) return;
    super.handleInput(data);
  }
}

export async function openCopyMenu(
  ctx: ExtensionContext,
  copy: (text: string) => Promise<void> = copyToClipboard,
): Promise<void> {
  const { tree, messages } = copyableBranch(ctx.sessionManager.getBranch());
  if (messages.size === 0) {
    ctx.ui.notify("no messages to copy", "warning");
    return;
  }

  const copyMessage = async (message: CopyableMessage): Promise<void> => {
    try {
      await copy(message.text);
      ctx.ui.notify(`copied ${message.role} message`, "info");
    } catch (error) {
      ctx.ui.notify(`copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  let pendingCopy = Promise.resolve();
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const finish = (message: CopyableMessage | undefined) => {
      done();
      if (message === undefined) {
        ctx.ui.notify("selected message has no text", "warning");
        return;
      }
      pendingCopy = copyMessage(message);
    };
    const selector = new CopyMessageSelector(
      tree,
      null,
      tui.terminal.rows,
      keys,
      theme,
      (entryId) => finish(messages.get(entryId)),
      () => done(),
    );
    selector.onCopy = () => finish(messages.get(selector.getTreeList().getSelectedNode()?.entry.id ?? ""));
    return selector;
  });
  await pendingCopy;
}

export function installCopyCommand(ctx: ExtensionContext): () => void {
  return patchCopyCommand((options, original) =>
    options?.preferSelection ? original(options) : openCopyMenu(ctx));
}
