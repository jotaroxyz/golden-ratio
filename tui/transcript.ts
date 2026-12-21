import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";
import { isRecord } from "../util.ts";
import {
  ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE, compactionOf, entryTimestamp, isMessageEntry,
} from "../session.ts";

export type TranscriptMessage = AgentMessage;
type ResolvedTool = ConstructorParameters<typeof ToolExecutionComponent>[4];
type AssistantPayload = Parameters<AssistantMessageComponent["updateContent"]>[0];
type AssistantPart = AssistantPayload["content"][number];

/** Convert session-branch entries into renderable transcript messages. */
export function branchMessages(entries: Iterable<unknown>, options: { summaries?: boolean } = {}): TranscriptMessage[] {
  return [...entries].flatMap((entry) => {
    if (isMessageEntry(entry)) return [entry.message];
    const compaction = options.summaries === false ? undefined : compactionOf(entry);
    const timestamp = entryTimestamp(entry);
    return compaction ? [{
      role: "compactionSummary",
      summary: compaction.summary,
      tokensBefore: compaction.tokensBefore,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    }] : [];
  });
}

function userMessageText(message: TranscriptMessage): string {
  const content: unknown = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "[image]").join("\n");
}

function isAssistantPart(part: unknown): part is AssistantPart {
  if (!isRecord(part)) return false;
  if (part.type === "text") return typeof part.text === "string";
  if (part.type === "thinking") return typeof part.thinking === "string";
  if (part.type === "toolCall") {
    return typeof part.id === "string" && typeof part.name === "string" && isRecord(part.arguments);
  }
  return false;
}

export interface TranscriptRendererOptions {
  tui: TUI;
  hideThinking?: boolean;
}

export interface TranscriptContext {
  cwd: string;
  streaming?: TranscriptMessage;
  resolveTool?: (name: string) => ResolvedTool;
}

/** Renders transcript messages into pi components, preserving component caches across revisions. */
export class TranscriptRenderer {
  private users = new Map<number, UserMessageComponent>();
  private assistants = new Map<number, AssistantMessageComponent>();
  private tools = new Map<string, ToolExecutionComponent>();

  constructor(private options: TranscriptRendererOptions) {}

  reset(): void {
    for (const cache of [this.users, this.assistants, this.tools]) cache.clear();
  }

  render(container: Container, messages: readonly TranscriptMessage[], context: TranscriptContext): void {
    for (const [index, message] of messages.entries()) {
      try {
        if (message.role === USER_ROLE) {
          const user = this.users.get(index) ?? new UserMessageComponent(userMessageText(message));
          this.users.set(index, user);
          container.addChild(user);
        } else if (message.role === ASSISTANT_ROLE) {
          // Invalid persisted assistant parts are dropped; a missing content array makes the message unrenderable.
          const raw: unknown = (message as { content?: unknown }).content;
          if (!Array.isArray(raw)) continue;
          const valid = raw.filter((part: unknown): part is AssistantPart => isAssistantPart(part));
          const content = valid.length === raw.length ? (raw as AssistantPayload["content"]) : valid;
          const streaming = message === context.streaming;
          const assistant = this.assistants.get(index) ?? new AssistantMessageComponent(undefined, this.options.hideThinking);
          this.assistants.set(index, assistant);
          assistant.updateContent(content === raw ? message : { ...message, content }, streaming);
          container.addChild(assistant);
          for (const part of content) {
            if (part.type !== "toolCall") continue;
            let tool = this.tools.get(part.id);
            if (tool) tool.updateArgs(part.arguments);
            else this.tools.set(part.id, tool = new ToolExecutionComponent(
              part.name, part.id, part.arguments, { showImages: false }, context.resolveTool?.(part.name), this.options.tui, context.cwd,
            ));
            if (!streaming) tool.setArgsComplete();
            container.addChild(tool);
          }
        } else if (message.role === TOOL_RESULT_ROLE) this.tools.get(message.toolCallId)?.updateResult(message);
        else if (message.role === "compactionSummary") container.addChild(new Text(`compacted\n${message.summary}`, 1, 0));
      } catch { /* A malformed persisted entry must never escape into the host renderer. */ }
    }
  }
}
