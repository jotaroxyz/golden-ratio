import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, BashExecutionComponent, BranchSummaryMessageComponent,
  CustomMessageComponent, ToolExecutionComponent, UserMessageComponent,
  createBashToolDefinition, createEditToolDefinition, createFindToolDefinition,
  createGrepToolDefinition, createLsToolDefinition, createPowerShellToolDefinition,
  createReadToolDefinition, createWriteToolDefinition,
  sessionEntryToContextMessages, type MessageRenderer, type SessionEntry,
  type ToolRenderers, type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type TUI } from "@earendil-works/pi-tui";
import { isRecord } from "../util.ts";
import { ASSISTANT_ROLE, TOOL_RESULT_ROLE, USER_ROLE } from "../session.ts";
import { withUserPromptIterations } from "../piutify/user.ts";
import { singleLine, stripTerminalControls, terminalLine } from "./text.ts";

export type TranscriptMessage = AgentMessage;
type ResolvedTool = ConstructorParameters<typeof ToolExecutionComponent>[4];
type AssistantPayload = Parameters<AssistantMessageComponent["updateContent"]>[0];
type AssistantPart = AssistantPayload["content"][number];
type ToolResultPayload = Parameters<ToolExecutionComponent["updateResult"]>[0];
type ToolResultPart = ToolResultPayload["content"][number];

const TRUNCATED = { truncated: true } as TruncationResult;
const convertedEntries = new WeakMap<object, AgentMessage[]>();
const RENDERABLE_ROLES: ReadonlySet<string> = new Set([
  USER_ROLE, ASSISTANT_ROLE, TOOL_RESULT_ROLE, "custom", "compactionSummary", "branchSummary", "bashExecution",
]);

const isRenderableRole = (role: unknown): role is string => typeof role === "string" && RENDERABLE_ROLES.has(role);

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
      if (!isRenderableRole(message.role)) continue;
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

/** Sanitized user prompt text, empty when the prompt renders nothing. */
export function userPromptText(message: TranscriptMessage): string {
  return stripTerminalControls(userMessageText(message));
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

/** Object keys are terminal text too; after sanitization, collisions keep the later entry. */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function sanitizeValue<T>(value: T): T {
  const results = new WeakMap<object, unknown>();
  const active = new WeakSet<object>();
  const visit = (input: unknown): unknown => {
    if (typeof input === "string") return stripTerminalControls(input);
    if (Array.isArray(input)) {
      if (results.has(input)) return results.get(input);
      if (active.has(input)) return input;
      active.add(input);
      let copy: unknown[] | undefined;
      for (let index = 0; index < input.length; index++) {
        const item: unknown = input[index];
        const clean = visit(item);
        if (!copy) {
          if (clean !== item) {
            copy = input.slice(0, index);
            copy.push(clean);
          }
        } else {
          copy.push(clean);
        }
      }
      const sanitized = copy ?? input;
      active.delete(input);
      results.set(input, sanitized);
      return sanitized;
    }
    if (!isRecord(input)) return input;
    if (results.has(input)) return results.get(input);
    if (active.has(input)) return input;
    active.add(input);
    const entries = Object.entries(input);
    let copy: Record<string, unknown> | undefined;
    for (let index = 0; index < entries.length; index++) {
      const [key, item] = entries[index]!;
      const cleanKey = stripTerminalControls(key);
      const clean = visit(item);
      if (!copy) {
        if (cleanKey === key && clean === item) continue;
        copy = {};
        for (let prior = 0; prior < index; prior++) {
          const [priorKey, priorItem] = entries[prior]!;
          defineOwn(copy, priorKey, priorItem);
        }
      }
      defineOwn(copy, cleanKey, clean);
    }
    const sanitized = copy ?? input;
    active.delete(input);
    results.set(input, sanitized);
    return sanitized;
  };
  return visit(value) as T;
}

function sanitizeParts<T>(parts: T[], sanitize: (part: T) => T): T[] {
  let copy: T[] | undefined;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    const clean = sanitize(part);
    if (!copy) {
      if (clean !== part) {
        copy = parts.slice(0, index);
        copy.push(clean);
      }
    } else {
      copy.push(clean);
    }
  }
  return copy ?? parts;
}

function sanitizeAssistantPart(part: AssistantPart): AssistantPart {
  if (part.type === "text") {
    const text = stripTerminalControls(part.text);
    return text === part.text ? part : { ...part, text };
  }
  if (part.type === "thinking") {
    const thinking = stripTerminalControls(part.thinking);
    return thinking === part.thinking ? part : { ...part, thinking };
  }
  const args = sanitizeValue(part.arguments);
  return args === part.arguments ? part : { ...part, arguments: args };
}

function sanitizeAssistantPayload(message: TranscriptMessage, content: AssistantPayload["content"], source: unknown): AssistantPayload {
  const raw = message as unknown as Record<string, unknown>;
  const rawError = raw.errorMessage;
  const errorMessage = typeof rawError === "string" ? stripTerminalControls(rawError) : rawError;
  if (source === content && errorMessage === rawError) return message as unknown as AssistantPayload;
  const payload: Record<string, unknown> = { ...raw, content };
  if (typeof rawError === "string") payload.errorMessage = errorMessage;
  return payload as unknown as AssistantPayload;
}

function sanitizeToolResultPart(part: ToolResultPart): ToolResultPart {
  if (part.type === "text" && typeof part.text === "string") {
    const text = stripTerminalControls(part.text);
    return text === part.text ? part : { ...part, text };
  }
  if (part.type === "image" && typeof part.mimeType === "string") {
    const mimeType = stripTerminalControls(part.mimeType);
    return mimeType === part.mimeType ? part : { ...part, mimeType };
  }
  if (typeof part.text === "string") {
    const text = stripTerminalControls(part.text);
    return text === part.text ? part : { ...part, text };
  }
  return part;
}

function sanitizeCustomContent(content: unknown): unknown {
  if (typeof content === "string") return stripTerminalControls(content);
  if (!Array.isArray(content)) return content;
  return content.map((part: unknown) => {
    if (!isRecord(part)) return part;
    let copy: Record<string, unknown> | undefined;
    for (const key of ["text", "mimeType"] as const) {
      const value = part[key];
      if (typeof value !== "string") continue;
      const clean = stripTerminalControls(value);
      if (clean !== value) {
        copy ??= { ...part };
        copy[key] = clean;
      }
    }
    return copy ?? part;
  });
}

function assistantTerminalError(message: TranscriptMessage): string | undefined {
  if (message.role !== ASSISTANT_ROLE) return undefined;
  if (message.stopReason === "aborted") {
    const detail = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
    return detail && detail !== "Request was aborted" ? detail : "Operation aborted";
  }
  if (message.stopReason === "error") return message.errorMessage || "Error";
  return undefined;
}

function sameToolPresentation(left: ResolvedTool, right: ResolvedTool): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.renderShell === right.renderShell
    && left.renderCall === right.renderCall
    && left.renderResult === right.renderResult;
}

const builtInRendererCache = new Map<string, ResolvedTool>();
function builtInToolRenderers(name: string): ToolRenderers | undefined {
  if (builtInRendererCache.has(name)) return builtInRendererCache.get(name) as ToolRenderers | undefined;
  let definition: NonNullable<ResolvedTool>;
  switch (name) {
    case "bash": definition = createBashToolDefinition(""); break;
    case "powershell": definition = createPowerShellToolDefinition(""); break;
    case "read": definition = createReadToolDefinition(""); break;
    case "edit": definition = createEditToolDefinition(""); break;
    case "write": definition = createWriteToolDefinition(""); break;
    case "grep": definition = createGrepToolDefinition(""); break;
    case "find": definition = createFindToolDefinition(""); break;
    case "ls": definition = createLsToolDefinition(""); break;
    default:
      builtInRendererCache.set(name, undefined);
      return undefined;
  }
  const renderers: ToolRenderers = {
    renderShell: definition.renderShell,
    renderCall: definition.renderCall,
    renderResult: definition.renderResult,
  };
  builtInRendererCache.set(name, renderers);
  return renderers;
}

function withBuiltInToolRenderers(name: string, definition: ResolvedTool): ToolRenderers | undefined {
  if (!definition) return builtInToolRenderers(name);
  return {
    renderShell: definition.renderShell,
    renderCall: definition.renderCall,
    renderResult: definition.renderResult,
  };
}

interface TranscriptExtensionRunner {
  resolveToolRenderers(name: string, base: () => ToolRenderers | undefined): ToolRenderers | undefined;
  getMessageRenderer(customType: string): MessageRenderer | undefined;
}

export interface TranscriptSession {
  getToolDefinition(name: string): ResolvedTool;
  readonly extensionRunner?: TranscriptExtensionRunner;
}

export interface TranscriptRendererOptions {
  tui: TUI;
  hideThinking?: boolean;
}

export interface TranscriptContext {
  cwd: string;
  streaming?: TranscriptMessage;
  resolveTool?: (name: string) => ResolvedTool;
  resolveMessage?: (customType: string) => MessageRenderer | undefined;
  /** First user-prompt ordinal for this message slice; defaults to 1. */
  userPromptOrdinal?: number;
}

const sessionContexts = new WeakMap<object, Pick<TranscriptContext, "resolveTool" | "resolveMessage">>();

/** Build the same tool-renderer and custom-message presentation pipeline pi chat uses for a live session. */
export function sessionTranscriptContext(session: TranscriptSession | undefined): Pick<TranscriptContext, "resolveTool" | "resolveMessage"> {
  if (!session) return {};
  let presentation = sessionContexts.get(session);
  if (presentation) return presentation;
  const resolvedTools = new Map<string, { runner: unknown; source: ResolvedTool; resolved: ResolvedTool }>();
  const resolveTool = (name: string): ResolvedTool => {
    const runner = session.extensionRunner;
    const source = session.getToolDefinition(name);
    const cached = resolvedTools.get(name);
    if (cached && cached.runner === runner && cached.source === source) return cached.resolved;
    const base = () => withBuiltInToolRenderers(name, source);
    const resolved = runner ? runner.resolveToolRenderers(name, base) : base();
    resolvedTools.set(name, { runner, source, resolved });
    return resolved;
  };
  const resolveMessage = (customType: string): MessageRenderer | undefined =>
    session.extensionRunner?.getMessageRenderer(customType);
  presentation = { resolveTool, resolveMessage };
  sessionContexts.set(session, presentation);
  return presentation;
}

interface CachedUser {
  text: string;
  ordinal: number;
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
  synthetic?: string;
  component: ToolExecutionComponent;
}

type CachedExtra =
  | { role: "compactionSummary"; summary: string; component: Text }
  | { role: "branchSummary"; summary: string; component: BranchSummaryMessageComponent }
  | {
    role: "custom";
    customType: string;
    content: unknown;
    details: unknown;
    renderer: MessageRenderer | undefined;
    component: CustomMessageComponent;
  }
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
    let userPromptOrdinal = typeof context.userPromptOrdinal === "number" && Number.isFinite(context.userPromptOrdinal)
      ? Math.max(1, Math.floor(context.userPromptOrdinal))
      : 1;

    for (const [index, message] of messages.entries()) {
      try {
        if (!isRenderableRole((message as { role?: unknown }).role)) continue;
        if (message.role === USER_ROLE) {
          const text = userPromptText(message);
          if (!text.trim()) continue;
          const ordinal = userPromptOrdinal++;
          const cached = this.users.get(index);
          if (cached?.text === text && cached.ordinal === ordinal) {
            container.addChild(cached.component);
          } else {
            const component = withUserPromptIterations([ordinal], () => new UserMessageComponent(text));
            this.users.set(index, { text, ordinal, component });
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
            content = sanitizeParts(normalizedParts(raw, isAssistantPart), sanitizeAssistantPart);
            assistant = cached?.component ?? new AssistantMessageComponent(undefined, this.options.hideThinking);
            const payload = sanitizeAssistantPayload(message, content, source);
            assistant.updateContent(payload, streaming);
            this.assistants.set(index, { message, source, content, streaming, component: assistant });
          }
          container.addChild(assistant);
          seenAssistants.add(index);
          const terminalError = streaming ? undefined : assistantTerminalError(message);
          for (const part of content) {
            if (part.type !== "toolCall") continue;
            const resolved = context.resolveTool ? context.resolveTool(part.name) : builtInToolRenderers(part.name);
            const cachedTool = this.tools.get(part.id);
            let tool: ToolExecutionComponent;
            let entry: CachedTool;
            if (
              cachedTool
              && cachedTool.name === part.name
              && sameToolPresentation(cachedTool.resolved, resolved)
              && cachedTool.cwd === context.cwd
            ) {
              tool = cachedTool.component;
              entry = cachedTool;
              entry.resolved = resolved;
              if (streaming || entry.args !== part.arguments) {
                tool.updateArgs(part.arguments);
                entry.args = part.arguments;
              }
              if (!streaming && !entry.complete) {
                tool.setArgsComplete();
                entry.complete = true;
              }
            } else {
              const displayName = singleLine(part.name) || "Tool";
              tool = new ToolExecutionComponent(
                displayName, stripTerminalControls(part.id), part.arguments,
                { showImages: false }, resolved, this.options.tui, context.cwd,
              );
              entry = {
                name: part.name, resolved, cwd: context.cwd, args: part.arguments, complete: false, component: tool,
              };
              this.tools.set(part.id, entry);
              if (!streaming) {
                tool.setArgsComplete();
                entry.complete = true;
              }
            }
            if (terminalError !== undefined && entry.resultMessage === undefined) {
              const text = stripTerminalControls(terminalError);
              if (entry.synthetic !== text) {
                tool.updateResult({ content: [{ type: "text", text }], isError: true });
                entry.synthetic = text;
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
          const content = sanitizeParts(normalizedParts(raw, isToolResultPart), sanitizeToolResultPart);
          const rawDetails = (message as { details?: unknown }).details;
          const details = sanitizeValue(rawDetails);
          let payload: ToolResultPayload;
          if (source === content && details === rawDetails) {
            payload = message;
          } else {
            payload = {
              ...message,
              content,
              ...(details !== rawDetails ? { details } : {}),
            };
          }
          cached.component.updateResult(payload);
          cached.resultMessage = message;
          cached.resultSource = source;
          cached.synthetic = undefined;
        } else if (message.role === "compactionSummary") {
          const summary = stripTerminalControls(message.summary);
          const cached = this.extras.get(index);
          if (cached?.role === "compactionSummary" && cached.summary === summary) {
            container.addChild(cached.component);
          } else {
            const component = new Text(`compacted\n${summary}`, 1, 0);
            this.extras.set(index, { role: "compactionSummary", summary, component });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "branchSummary") {
          const summary = stripTerminalControls(message.summary);
          const cached = this.extras.get(index);
          if (cached?.role === "branchSummary" && cached.summary === summary) {
            container.addChild(cached.component);
          } else {
            const payload = summary === message.summary ? message : { ...message, summary };
            const component = new BranchSummaryMessageComponent(payload);
            this.extras.set(index, { role: "branchSummary", summary, component });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "custom") {
          if (!message.display) continue;
          const renderer = context.resolveMessage?.(message.customType);
          const rawDetails = (message as { details?: unknown }).details;
          const cached = this.extras.get(index);
          if (
            cached?.role === "custom"
            && cached.customType === message.customType
            && cached.content === message.content
            && cached.details === rawDetails
            && cached.renderer === renderer
          ) {
            container.addChild(cached.component);
          } else {
            const customType = singleLine(message.customType) || "custom";
            const content = sanitizeCustomContent(message.content);
            const details = sanitizeValue(rawDetails);
            const payload = customType === message.customType && content === message.content && details === rawDetails
              ? message
              : {
                ...message,
                customType,
                content,
                ...(details !== rawDetails ? { details } : {}),
              };
            const component = new CustomMessageComponent(payload as ConstructorParameters<typeof CustomMessageComponent>[0], renderer);
            this.extras.set(index, {
              role: "custom", customType: message.customType, content: message.content,
              details: rawDetails, renderer, component,
            });
            container.addChild(component);
          }
          seenExtras.add(index);
        } else if (message.role === "bashExecution") {
          const command = terminalLine(message.command);
          const output = stripTerminalControls(message.output);
          const fullOutputPath = message.fullOutputPath === undefined ? undefined : terminalLine(message.fullOutputPath);
          const fullOutputError = message.fullOutputError === undefined ? undefined : stripTerminalControls(message.fullOutputError);
          const cached = this.extras.get(index);
          if (
            cached?.role === "bashExecution"
            && cached.command === command
            && cached.output === output
            && cached.exitCode === message.exitCode
            && cached.cancelled === message.cancelled
            && cached.truncated === message.truncated
            && cached.excludeFromContext === message.excludeFromContext
            && cached.fullOutputPath === fullOutputPath
            && cached.fullOutputError === fullOutputError
          ) {
            container.addChild(cached.component);
          } else {
            const bash = new BashExecutionComponent(command, this.options.tui, message.excludeFromContext);
            try {
              if (output) bash.appendOutput(output);
              bash.setComplete(
                message.exitCode, message.cancelled, message.truncated ? TRUNCATED : undefined,
                fullOutputPath, fullOutputError,
              );
            } catch (error) {
              bash.setComplete(undefined, true);
              throw error;
            }
            this.extras.set(index, {
              role: "bashExecution",
              command,
              output,
              exitCode: message.exitCode,
              cancelled: message.cancelled,
              truncated: message.truncated,
              excludeFromContext: message.excludeFromContext,
              fullOutputPath,
              fullOutputError,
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
