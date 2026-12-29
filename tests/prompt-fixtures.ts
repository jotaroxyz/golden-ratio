import { EventEmitter } from "node:events";
import type {
  BuildSystemPromptOptions, ContextWithSystemEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PromptInputs } from "../prompt.ts";
import type { PromptConfig } from "../system-prompt/model.ts";

export type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type BeforeHook = (event: { systemPromptOptions: BuildSystemPromptOptions & { sections?: Record<string, string> } }, ctx: ExtensionContext) => unknown;
type BeforeStartHook = (event: { systemPromptOptions: PromptInputs }, context: ExtensionContext) => unknown;
type ContextHook = (event: { type: "context_with_system"; messages: ContextWithSystemEvent["messages"] }, ctx: ExtensionContext) => unknown;
type ToolHook = (event: { toolName: string; input: Record<string, unknown> }) => { block: boolean; reason: string } | undefined;

export function extensionApi(emitter: EventEmitter, initialTools: string[] = ["read", "bash"]) {
  let active = [...initialTools];
  const pushed: string[][] = [];
  const pi = {
    events: {
      emit: (channel: string, data: unknown) => emitter.emit(channel, data),
      on: (channel: string, handler: (data: unknown) => void) => {
        emitter.on(channel, handler);
        return () => emitter.off(channel, handler);
      },
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      emitter.on(event, handler);
      return () => emitter.off(event, handler);
    },
    getActiveTools: () => [...active],
    setActiveTools: (tools: string[]) => { active = [...tools]; pushed.push([...tools]); },
  } as unknown as ExtensionAPI;
  return { pi, active: () => [...active], pushed };
}

export async function beforeStart(events: EventEmitter, options: PromptInputs, ctx: ExtensionContext = {} as ExtensionContext): Promise<void> {
  for (const listener of [...events.listeners("before_agent_start")]) {
    await (listener as BeforeHook)({ systemPromptOptions: options }, ctx);
  }
}

export async function contextWithSystem(events: EventEmitter, messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext = {} as ExtensionContext): Promise<ContextWithSystemEvent["messages"]> {
  let current = messages;
  for (const listener of [...events.listeners("context_with_system")]) {
    const result = await (listener as ContextHook)({ type: "context_with_system", messages: current }, ctx) as { messages?: ContextWithSystemEvent["messages"] } | undefined;
    if (result?.messages) current = result.messages;
  }
  return current;
}

export function toolCall(events: EventEmitter, toolName: string): { block: boolean; reason: string } | undefined {
  let result: { block: boolean; reason: string } | undefined;
  for (const listener of events.listeners("tool_call")) {
    result = (listener as ToolHook)({ toolName, input: {} });
    if (result) return result;
  }
  return result;
}

export const systemMessage = (content: string, extra: Record<string, unknown> = {}) =>
  ({ role: "system", content, timestamp: 0, ...extra }) as unknown as ContextWithSystemEvent["messages"][number];
export const userMessage = (text: string) =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) as unknown as ContextWithSystemEvent["messages"][number];

interface PromptHost {
  pi: ExtensionAPI;
  events: EventEmitter;
  commands: Map<string, Command>;
  pushed: string[][];
  entries: { customType: string; data: unknown }[];
  notifications: string[];
  active: () => string[];
  context: ExtensionContext & ExtensionCommandContext;
}

export function promptHost(root: string, activeTools: string[] = ["read", "write"]): PromptHost {
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  const pushed: string[][] = [];
  const entries: { customType: string; data: unknown }[] = [];
  const notifications: string[] = [];
  let active = [...activeTools];
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => { commands.set(name, command); },
    registerTool: () => {},
    appendEntry: (customType: string, data: unknown) => { entries.push({ customType, data }); },
    getSettings: () => ({}),
    getActiveTools: () => [...active],
    setActiveTools: (tools: string[]) => {
      active = [...tools];
      pushed.push([...tools]);
    },
  } as unknown as ExtensionAPI;
  const context = {
    cwd: root,
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: (message: string) => { notifications.push(message); },
      setStatus: () => {},
      select: () => Promise.resolve(undefined),
      input: () => Promise.resolve(undefined),
    },
    sessionManager: { getBranch: () => [] },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  return { pi, events, commands, pushed, entries, notifications, active: () => [...active], context };
}

export async function beforeAgentStart(events: EventEmitter, options: PromptInputs, context: ExtensionContext): Promise<void> {
  for (const listener of events.listeners("before_agent_start")) {
    const result = (listener as BeforeStartHook)({ systemPromptOptions: options }, context);
    if (result instanceof Promise) await result;
  }
}

export function promptConfig(disabledTools: string[]): PromptConfig {
  return {
    version: 2,
    enabled: true,
    active: "custom",
    profiles: [{
      id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
      includeNew: true, interpolate: false, variables: {}, disabledTools,
    }],
  };
}
