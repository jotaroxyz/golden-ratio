import {
  copyToClipboard,
  TreeSelectorComponent,
  type ExtensionContext,
  type KeybindingsManager,
  type SessionTreeNode,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, Text } from "@earendil-works/pi-tui";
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

interface CopyableSource {
  role: CopyableRole;
  content: unknown;
}

const NON_WHITESPACE = /\S/;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function hasMessageText(content: unknown): boolean {
  if (typeof content === "string") return NON_WHITESPACE.test(content);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string" && NON_WHITESPACE.test(part.text)) {
      return true;
    }
  }
  return false;
}

function copyableMessageOf(entry: { role?: unknown; content?: unknown }): CopyableMessage | undefined {
  if (entry.role !== "user" && entry.role !== "assistant") return undefined;
  const text = messageText(entry.content);
  return text.trim() ? { role: entry.role, text } : undefined;
}

function copyableSourceOf(entry: { role?: unknown; content?: unknown }): CopyableSource | undefined {
  if (entry.role !== "user" && entry.role !== "assistant") return undefined;
  return hasMessageText(entry.content) ? { role: entry.role, content: entry.content } : undefined;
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

function branchOf<T>(
  entries: Iterable<unknown>,
  messageOf: (entry: { role?: unknown; content?: unknown }) => T | undefined,
): { tree: SessionTreeNode[]; messages: Map<string, T> } {
  const messages = new Map<string, T>();
  let root: SessionTreeNode | undefined;
  let tail: SessionTreeNode | undefined;
  let parentId: string | null = null;
  for (const entry of entries) {
    if (!isMessageEntry(entry)) continue;
    const message = messageOf(entry.message);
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

export function copyableBranch(entries: Iterable<unknown>): {
  tree: SessionTreeNode[];
  messages: Map<string, CopyableMessage>;
} {
  return branchOf(entries, copyableMessageOf);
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

interface TreeListInternals {
  filteredNodes: unknown[];
  selectedIndex: number;
  maxVisibleLines: number;
  searchQuery: string;
  foldedNodes: Set<string>;
  applyFilter(): void;
}

function printableInput(data: string): string | undefined {
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) return decoded;
  if (data.length === 0) return undefined;
  for (const char of data) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return undefined;
  }
  return data;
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

  private list(): TreeListInternals {
    return this.getTreeList() as unknown as TreeListInternals;
  }

  private handleCore(data: string): boolean {
    const list = this.list();
    if (this.keys.matches(data, "tui.select.up")) {
      list.selectedIndex = list.selectedIndex === 0 ? list.filteredNodes.length - 1 : list.selectedIndex - 1;
      return true;
    }
    if (this.keys.matches(data, "tui.select.down")) {
      list.selectedIndex = list.selectedIndex === list.filteredNodes.length - 1 ? 0 : list.selectedIndex + 1;
      return true;
    }
    if (this.keys.matches(data, "tui.editor.cursorLeft") || this.keys.matches(data, "tui.select.pageUp")) {
      list.selectedIndex = Math.max(0, list.selectedIndex - list.maxVisibleLines);
      return true;
    }
    if (this.keys.matches(data, "tui.editor.cursorRight") || this.keys.matches(data, "tui.select.pageDown")) {
      list.selectedIndex = Math.min(list.filteredNodes.length - 1, list.selectedIndex + list.maxVisibleLines);
      return true;
    }
    if (this.keys.matches(data, "tui.select.confirm")) {
      const selected = this.getTreeList().getSelectedNode();
      if (selected) this.getTreeList().onSelect?.(selected.entry.id);
      return true;
    }
    if (this.keys.matches(data, "app.message.copy")) {
      this.getTreeList().copySelected();
      return true;
    }
    if (this.keys.matches(data, "tui.select.cancel")) {
      if (list.searchQuery.length > 0) {
        list.searchQuery = "";
        list.foldedNodes.clear();
        list.applyFilter();
      } else {
        this.getTreeList().onCancel?.();
      }
      return true;
    }
    if (this.keys.matches(data, "tui.editor.deleteCharBackward")) {
      if (list.searchQuery.length > 0) {
        list.searchQuery = list.searchQuery.slice(0, -1);
        list.foldedNodes.clear();
        list.applyFilter();
      }
      return true;
    }
    return false;
  }

  override handleInput(data: string): void {
    if (!IGNORED_KEYS.some((key) => this.keys.matches(data, key))) {
      super.handleInput(data);
      return;
    }
    if (this.handleCore(data)) return;
    // These are tree-only actions in the host selector and are intentionally hidden here.
    // On their collision keys, core controls win and printable input searches messages.
    const printable = printableInput(data);
    if (printable === undefined) return;
    const list = this.list();
    list.searchQuery += printable;
    list.foldedNodes.clear();
    list.applyFilter();
  }
}

export async function openCopyMenu(
  ctx: ExtensionContext,
  copy: (text: string) => Promise<void> = copyToClipboard,
): Promise<void> {
  const { tree, messages } = branchOf(ctx.sessionManager.getBranch(), copyableSourceOf);
  if (messages.size === 0) {
    ctx.ui.notify("no messages to copy", "warning");
    return;
  }

  const copyMessage = async (message: CopyableSource): Promise<void> => {
    try {
      await copy(messageText(message.content));
      ctx.ui.notify(`copied ${message.role} message`, "info");
    } catch (error) {
      ctx.ui.notify(`copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  let pendingCopy = Promise.resolve();
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const finish = (message: CopyableSource | undefined) => {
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
