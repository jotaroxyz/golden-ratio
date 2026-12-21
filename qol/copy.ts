import {
  copyToClipboard,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { patchCopyCommand } from "../host.ts";
import { isMessageEntry } from "../session.ts";
import { isRecord } from "../util.ts";

export type CopyableRole = "user" | "assistant";

export interface CopyableMessage {
  role: CopyableRole;
  text: string;
}

const PREVIEW_LENGTH = 96;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

export function copyableMessages(entries: Iterable<unknown>): CopyableMessage[] {
  const messages: CopyableMessage[] = [];
  for (const entry of entries) {
    if (!isMessageEntry(entry)) continue;
    const { role, content } = entry.message as { role?: unknown; content?: unknown };
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(content);
    if (text.trim()) messages.push({ role, text });
  }
  return messages;
}

function preview(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line;
}

export async function openCopyMenu(
  ctx: ExtensionContext,
  copy: (text: string) => Promise<void> = copyToClipboard,
): Promise<void> {
  const messages = copyableMessages(ctx.sessionManager.getBranch());
  if (messages.length === 0) {
    ctx.ui.notify("no messages to copy", "warning");
    return;
  }
  const choices = new Map<string, CopyableMessage>();
  const options = messages
    .map((message, index) => {
      const label = `${index + 1}. ${message.role}: ${preview(message.text)}`;
      choices.set(label, message);
      return label;
    })
    .reverse();
  const selected = await ctx.ui.select("copy message", options);
  const message = selected === undefined ? undefined : choices.get(selected);
  if (message === undefined) return;
  try {
    await copy(message.text);
    ctx.ui.notify(`copied ${message.role} message`, "info");
  } catch (error) {
    ctx.ui.notify(`copy failed: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

export function installCopyCommand(ctx: ExtensionContext): () => void {
  return patchCopyCommand((options, original) =>
    options?.preferSelection ? original(options) : openCopyMenu(ctx));
}
