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
const convertedEntries = new WeakMap<object, AgentMessage[]>();

/** Convert session-branch entries into renderable transcript messages. */
export function branchMessages(entries: Iterable<unknown>, options: { summaries?: boolean } = {}): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    let converted = convertedEntries.get(entry);
    if (!converted) {
      try {
        const fresh = sessionEntryToContextMessages(entry as unknown as SessionEntry);
        convertedEntries.set(entry, fresh);
        converted = fresh;
      } catch {
        continue;
      }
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

function normalizedParts<T>(raw: unknown[], isPart: (part: unknown) => part is T): T[] {
  let valid: T[] | undefined;
  for (let index = 0; index < raw.length; index++) {
    const part = raw[index];
    if (isPart(part)) valid?.push(part);
    else if (!valid) valid = raw.slice(0, index) as unknown as T[];
  }
  return valid ?? (raw as unknown as T[]);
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

interface CachedAssistant {
  message: TranscriptMessage;
  source: unknown;
  content: AssistantPayload["content"];
  streaming: boolean;
  component: AssistantMessageComponent;
}

interface CachedTool {
  name: string;
  resolved: ResolvedTool;
  cwd: string;
  args: unknown;
  complete: boolean;
  resultMessage?: TranscriptMessage;
  resultSource?: unknown;
  component: ToolExecutionComponent;
}

type CachedExtra =
  | { role: "compactionSummary"; summary: string; component: Text }
  | { role: "branchSummary"; summary: string; component: BranchSummaryMessageComponent }
  | { role: "custom"; customType: string; content: string | readonly unknown[]; component: CustomMessageComponent }
  | {
    role: "bashExecution";
    command: string;
    output: string;
    exitCode: number | undefined;
    cancelled: boolean;
    truncated: boolean;
    excludeFromContext: boolean | undefined;
    fullOutputPath: string | undefined;
    fullOutputError: string | undefined;
    component: BashExecutionComponent;
  };

/** Renders transcript messages into pi components, preserving component caches across revisions. */
export class TranscriptRenderer {
  private users = new Map<number, CachedUser>();
  private assistants = new Map<number, CachedAssistant>();
  private tools = new Map<string, CachedTool>();
  private extras = new Map<number, CachedExtra>();

  constructor(private options: TranscriptRendererOptions) {}

  reset(): void {
    this.users.clear();
    this.assistants.clear();
    this.tools.clear();
    this.extras.clear();
  }

  render(container: Container, messages: readonly TranscriptMessage[], context: TranscriptContext): void {
    const seenUsers = new Set<number>();
    const seenAssistants = new Set<number>();
    const seenTools = new Set<string>();
    const seenExtras = new Set<number>();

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
          seenUsers.add(index);
        } else if (message.role === ASSISTANT_ROLE) {
          const source: unknown = (message as { content?: unknown }).content;
          const streaming = message === context.streaming;
          const cached = this.assistants.get(index);
          let content: AssistantPayload["content"];
          let assistant: AssistantMessageComponent;
          if (cached && !streaming && !cached.streaming && cached.message === message && cached.source === source) {
            content = cached.content;
            assistant = cached.component;
          } else {
            // Null/missing content is empty like pi; genuinely malformed non-arrays stay unrenderable.
            const raw: unknown = source ?? [];
            if (!Array.isArray(raw)) continue;
            content = normalizedParts(raw, isAssistantPart);
            assistant = cached?.component ?? new AssistantMessageComponent(undefined, this.options.hideThinking);
            const payload = source === content ? message : { ...message, content };
            assistant.updateContent(payload, streaming);
            this.assistants.set(index, { message, source, content, streaming, component: assistant });
          }
          container.addChild(assistant);
          seenAssistants.add(index);
          for (const part of content) {
            if (part.type !== "toolCall") continue;
            const resolved = context.resolveTool?.(part.name);
            const cachedTool = this.tools.get(part.id);
            let tool: ToolExecutionComponent;
            if (cachedTool && cachedTool.name === part.name && cachedTool.resolved === resolved && cachedTool.cwd === context.cwd) {
              tool = cachedTool.component;
              if (streaming || cachedTool.args !== part.arguments) {
                tool.updateArgs(part.arguments);
                cachedTool.args = part.arguments;
              }
              if (!streaming && !cachedTool.complete) {
                tool.setArgsComplete();
                cachedTool.complete = true;
              }
            } else {
              tool = new ToolExecutionComponent(
                part.name, part.id, part.arguments, { showImages: false }, resolved, this.options.tui, context.cwd,
              );
              const entry: CachedTool = {
                name: part.name, resolved, cwd: context.cwd, args: part.arguments, complete: false, component: tool,
              };
              this.tools.set(part.id, entry);
              if (!streaming) {
                tool.setArgsComplete();
                entry.complete = true;
              }
            }
            container.addChild(tool);
            seenTools.add(part.id);
          }
        } else if (message.role === TOOL_RESULT_ROLE) {
          const cached = this.tools.get(message.toolCallId);
          if (!cached) continue;
          const source: unknown = (message as { content?: unknown }).content;
          if (cached.resultMessage === message && cached.resultSource === source) continue;
          const raw: unknown = source ?? [];
          if (!Array.isArray(raw)) continue;
          const content = normalizedParts(raw, isToolResultPart);
          const payload = source === content ? message as unknown as ToolResultPayload : { ...message, content };
          cached.component.updateResult(payload);
          cached.resultMessage = message;
          cached.resultSource = source;
        } else if (message.role === "compactionSummary") {
          const cached = this.extras.get(index);
          if (cached?.role === "compactionSummary" && cached.summary === message.summary) {
            container.addChild(cached.component);
          } else {
            const component = new Text(`compacted\n${message.summary}`, 1, 0);
            this.extras.set(index, { role: "compactionSummary", summary: message.summary, component });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "branchSummary") {
          const cached = this.extras.get(index);
          if (cached?.role === "branchSummary" && cached.summary === message.summary) {
            container.addChild(cached.component);
          } else {
            const component = new BranchSummaryMessageComponent(message);
            this.extras.set(index, { role: "branchSummary", summary: message.summary, component });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "custom") {
          if (!message.display) continue;
          const cached = this.extras.get(index);
          if (cached?.role === "custom" && cached.customType === message.customType && cached.content === message.content) {
            container.addChild(cached.component);
          } else {
            const component = new CustomMessageComponent(message);
            this.extras.set(index, {
              role: "custom", customType: message.customType, content: message.content, component,
            });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "bashExecution") {
          const cached = this.extras.get(index);
          if (
            cached?.role === "bashExecution"
            && cached.command === message.command
            && cached.output === message.output
            && cached.exitCode === message.exitCode
            && cached.cancelled === message.cancelled
            && cached.truncated === message.truncated
            && cached.excludeFromContext === message.excludeFromContext
            && cached.fullOutputPath === message.fullOutputPath
            && cached.fullOutputError === message.fullOutputError
          ) {
            container.addChild(cached.component);
          } else {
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
            this.extras.set(index, {
              role: "bashExecution",
              command: message.command,
              output: message.output,
              exitCode: message.exitCode,
              cancelled: message.cancelled,
              truncated: message.truncated,
              excludeFromContext: message.excludeFromContext,
              fullOutputPath: message.fullOutputPath,
              fullOutputError: message.fullOutputError,
              component: bash,
            });
            container.addChild(bash);
          }
          seenExtras.add(index);
        }
      } catch { /* A malformed persisted entry must never escape into the host renderer. */ }
    }

    for (const index of this.users.keys()) {
      if (!seenUsers.has(index)) this.users.delete(index);
    }
    for (const index of this.assistants.keys()) {
      if (!seenAssistants.has(index)) this.assistants.delete(index);
    }
    for (const index of this.extras.keys()) {
      if (!seenExtras.has(index)) this.extras.delete(index);
    }
    for (const id of this.tools.keys()) {
      if (!seenTools.has(id)) this.tools.delete(id);
    }
  }
}
