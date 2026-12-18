import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import { isRecord } from "../util.ts";
import {
  ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE, compactionOf, entryTimestamp, isMessageEntry,
} from "../session.ts";

export type TranscriptMessage = AgentMessage;
type ResolvedTool = ConstructorParameters<typeof ToolExecutionComponent>[4];

/** Convert session-branch entries into renderable transcript messages. */
export function branchMessages(entries: Iterable<unknown>, options: { summaries?: boolean } = {}): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [];
  const includeSummaries = options.summaries ?? true;
  for (const entry of entries) {
    if (isMessageEntry(entry)) {
      messages.push(entry.message);
      continue;
    }
    if (!includeSummaries) continue;
    const compaction = compactionOf(entry);
    if (!compaction) continue;
    const timestamp = entryTimestamp(entry);
    messages.push({
      role: "compactionSummary",
      summary: compaction.summary,
      tokensBefore: compaction.tokensBefore,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    });
  }
  return messages;
}

function userMessageText(message: TranscriptMessage): string {
  const content: unknown = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => {
    if (!isRecord(part)) return ["[image]"];
    return [part.type === "text" && typeof part.text === "string" ? part.text : "[image]"];
  }).join("\n");
}


export interface TranscriptRendererOptions {
  tui: TUI;
  hideThinking?: boolean;
  markdownTheme?: MarkdownTheme;
  hiddenThinkingLabel?: string;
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
    this.users.clear();
    this.assistants.clear();
    this.tools.clear();
  }

  render(container: Container, messages: readonly TranscriptMessage[], context: TranscriptContext): void {
    for (const [index, message] of messages.entries()) {
      if (message.role === USER_ROLE) {
        container.addChild(this.cached(this.users, index, () =>
          new UserMessageComponent(userMessageText(message), this.options.markdownTheme)));
      } else if (message.role === ASSISTANT_ROLE) {
        const streaming = message === context.streaming;
        const assistant = this.cached(this.assistants, index, () =>
          new AssistantMessageComponent(undefined, this.options.hideThinking, this.options.markdownTheme, this.options.hiddenThinkingLabel));
        assistant.updateContent(message, streaming);
        container.addChild(assistant);
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const existing = this.tools.get(part.id);
          const tool = existing ?? new ToolExecutionComponent(
            part.name, part.id, part.arguments, { showImages: false },
            context.resolveTool?.(part.name), this.options.tui, context.cwd,
          );
          if (!existing) this.tools.set(part.id, tool);
          else tool.updateArgs(part.arguments);
          if (!streaming) tool.setArgsComplete();
          container.addChild(tool);
        }
      } else if (message.role === TOOL_RESULT_ROLE) {
        this.tools.get(message.toolCallId)?.updateResult(message);
      } else if (message.role === "compactionSummary") {
        container.addChild(new Text(`compacted\n${message.summary}`, 1, 0));
      }
    }
  }

  private cached<K, C extends Component>(cache: Map<K, C>, key: K, create: () => C): C {
    const component = cache.get(key) ?? create();
    cache.set(key, component);
    return component;
  }
}
