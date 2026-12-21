import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, BashExecutionComponent, BranchSummaryMessageComponent,
  CustomMessageComponent, ToolExecutionComponent, UserMessageComponent,
  sessionEntryToContextMessages, type SessionEntry, type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";
import { isRecord } from "../util.ts";
import { ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE } from "../session.ts";

export type TranscriptMessage = AgentMessage;
type ResolvedTool = ConstructorParameters<typeof ToolExecutionComponent>[4];
type AssistantPayload = Parameters<AssistantMessageComponent["updateContent"]>[0];
type AssistantPart = AssistantPayload["content"][number];
type ToolResultPayload = Parameters<ToolExecutionComponent["updateResult"]>[0];
type ToolResultPart = ToolResultPayload["content"][number];

const TRUNCATED = { truncated: true } as TruncationResult;

/** Convert session-branch entries into renderable transcript messages. */
export function branchMessages(entries: Iterable<unknown>, options: { summaries?: boolean } = {}): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    let converted: AgentMessage[];
    try {
      converted = sessionEntryToContextMessages(entry as unknown as SessionEntry);
    } catch {
      continue;
    }
    for (const message of converted) {
      if (options.summaries === false && (message.role === "compactionSummary" || message.role === "branchSummary")) continue;
      if (message.role === "custom" && !message.display) continue;
      messages.push(message);
    }
  }
  return messages;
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

function isToolResultPart(part: unknown): part is ToolResultPart {
  if (!isRecord(part) || typeof part.type !== "string") return false;
  if (part.type === "text") return typeof part.text === "string";
  if (part.type === "image") return typeof part.data === "string" && typeof part.mimeType === "string";
  return true;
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

interface CachedUser {
  text: string;
  component: UserMessageComponent;
}

interface CachedTool {
  name: string;
  resolved: ResolvedTool;
  cwd: string;
  component: ToolExecutionComponent;
}

/** Renders transcript messages into pi components, preserving component caches across revisions. */
export class TranscriptRenderer {
  private users = new Map<number, CachedUser>();
  private assistants = new Map<number, AssistantMessageComponent>();
  private tools = new Map<string, CachedTool>();

  constructor(private options: TranscriptRendererOptions) {}

  reset(): void {
    this.users.clear();
    this.assistants.clear();
    this.tools.clear();
  }

  render(container: Container, messages: readonly TranscriptMessage[], context: TranscriptContext): void {
    for (const [index, message] of messages.entries()) {
      try {
        if (message.role === USER_ROLE) {
          const text = userMessageText(message);
          const cached = this.users.get(index);
          if (cached?.text === text) {
            container.addChild(cached.component);
          } else {
            const component = new UserMessageComponent(text);
            this.users.set(index, { text, component });
            container.addChild(component);
          }
        } else if (message.role === ASSISTANT_ROLE) {
          // Null/missing content is empty like pi; genuinely malformed non-arrays stay unrenderable.
          const raw: unknown = (message as { content?: unknown }).content ?? [];
          if (!Array.isArray(raw)) continue;
          const valid = raw.filter((part: unknown): part is AssistantPart => isAssistantPart(part));
          const content = valid.length === raw.length ? (raw as AssistantPayload["content"]) : valid;
          const streaming = message === context.streaming;
          const assistant = this.assistants.get(index) ?? new AssistantMessageComponent(undefined, this.options.hideThinking);
          this.assistants.set(index, assistant);
          assistant.updateContent({ ...message, content }, streaming);
          container.addChild(assistant);
          for (const part of content) {
            if (part.type !== "toolCall") continue;
            const resolved = context.resolveTool?.(part.name);
            const cached = this.tools.get(part.id);
            let tool: ToolExecutionComponent;
            if (cached && cached.name === part.name && cached.resolved === resolved && cached.cwd === context.cwd) {
              tool = cached.component;
              tool.updateArgs(part.arguments);
            } else {
              tool = new ToolExecutionComponent(
                part.name, part.id, part.arguments, { showImages: false }, resolved, this.options.tui, context.cwd,
              );
              this.tools.set(part.id, { name: part.name, resolved, cwd: context.cwd, component: tool });
            }
            if (!streaming) tool.setArgsComplete();
            container.addChild(tool);
          }
        } else if (message.role === TOOL_RESULT_ROLE) {
          const raw: unknown = (message as { content?: unknown }).content ?? [];
          if (!Array.isArray(raw)) continue;
          const valid = raw.filter((part: unknown): part is ToolResultPart => isToolResultPart(part));
          const content = valid.length === raw.length ? (raw as ToolResultPayload["content"]) : valid;
          this.tools.get(message.toolCallId)?.component.updateResult({ ...message, content });
        } else if (message.role === "compactionSummary") {
          container.addChild(new Text(`compacted\n${message.summary}`, 1, 0));
        } else if (message.role === "branchSummary") {
          container.addChild(new BranchSummaryMessageComponent(message));
        } else if (message.role === "custom") {
          if (message.display) container.addChild(new CustomMessageComponent(message));
        } else if (message.role === "bashExecution") {
          const bash = new BashExecutionComponent(message.command, this.options.tui, message.excludeFromContext);
          try {
            if (message.output) bash.appendOutput(message.output);
            bash.setComplete(
              message.exitCode, message.cancelled, message.truncated ? TRUNCATED : undefined,
              message.fullOutputPath, message.fullOutputError,
            );
          } catch (error) {
            bash.setComplete(undefined, true);
            throw error;
          }
          container.addChild(bash);
        }
      } catch { /* A malformed persisted entry must never escape into the host renderer. */ }
    }
  }
}
