import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ContextWithSystemEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import agents from "../agents/index.ts";
import { parsePersona } from "../agents/personas.ts";
import { SUBAGENTS_SECTION } from "../agents/policy.ts";
import { assemblePromptInputs, usePromptPipeline, type ProfileFinalizeResult, type PromptInputs } from "../prompt.ts";
import { isolateAgentDir } from "./isolate.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type BeforeHook = (event: { systemPromptOptions: BuildSystemPromptOptions & { sections?: Record<string, string> } }, ctx: ExtensionContext) => unknown;
type ContextHook = (event: { type: "context_with_system"; messages: ContextWithSystemEvent["messages"] }, ctx: ExtensionContext) => unknown;
type ToolHook = (event: { toolName: string; input: Record<string, unknown> }) => { block: boolean; reason: string } | undefined;

function extensionApi(emitter: EventEmitter, initialTools: string[] = ["read", "bash"]) {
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

async function beforeStart(events: EventEmitter, options: PromptInputs, ctx = {} as ExtensionContext): Promise<void> {
  for (const listener of [...events.listeners("before_agent_start")]) {
    await (listener as BeforeHook)({ systemPromptOptions: options }, ctx);
  }
}

async function contextWithSystem(events: EventEmitter, messages: ContextWithSystemEvent["messages"], ctx = {} as ExtensionContext): Promise<ContextWithSystemEvent["messages"]> {
  let current = messages;
  for (const listener of [...events.listeners("context_with_system")]) {
    const result = await (listener as ContextHook)({ type: "context_with_system", messages: current }, ctx) as { messages?: ContextWithSystemEvent["messages"] } | undefined;
    if (result?.messages) current = result.messages;
  }
  return current;
}

function toolCall(events: EventEmitter, toolName: string): { block: boolean; reason: string } | undefined {
  let result: { block: boolean; reason: string } | undefined;
  for (const listener of events.listeners("tool_call")) {
    result = (listener as ToolHook)({ toolName, input: {} });
    if (result) return result;
  }
  return result;
}

const systemMessage = (content: string, extra: Record<string, unknown> = {}) =>
  ({ role: "system", content, timestamp: 0, ...extra }) as unknown as ContextWithSystemEvent["messages"][number];
const userMessage = (text: string) =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 0 }) as unknown as ContextWithSystemEvent["messages"][number];

test("profile force stays request-scoped and never leaks through cloned options", async () => {
  const events = new EventEmitter();
  const host = extensionApi(events);
  const pipeline = usePromptPipeline(host.pi);
  let result: ProfileFinalizeResult = { forcePrompt: "OWN_1", disabledTools: [] };
  const external: (string | undefined)[] = [];
  pipeline.setProfile({
    load: () => ({ disabledTools: result.disabledTools ?? [] }),
    finalize: async ({ externalForce }) => { external.push(externalForce); return result; },
  });

  const options = { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"], forceSystemPrompt: "UPSTREAM_FORCE" } as unknown as PromptInputs;
  await beforeStart(events, options);
  const first = await contextWithSystem(events, [systemMessage("BASE"), userMessage("one")]);
  assert.equal(getCurrentSystemMessage(first)?.content, "OWN_1");
  assert.deepEqual(external, ["UPSTREAM_FORCE"]);
  assert.equal(options.forceSystemPrompt, undefined, "the live options object must not hold a force that next-turn clones replay");

  const nextTurnOptions = structuredClone(options);
  result = { forcePrompt: "OWN_2", disabledTools: [] };
  const second = await contextWithSystem(events, [systemMessage("BASE"), userMessage("two")]);
  assert.equal(getCurrentSystemMessage(second)?.content, "OWN_2");
  assert.deepEqual(external, ["UPSTREAM_FORCE", "UPSTREAM_FORCE"]);
  assert.equal(nextTurnOptions.forceSystemPrompt, undefined);

  result = { disabledTools: [] };
  const inherited = await contextWithSystem(events, [systemMessage("BASE"), userMessage("three")]);
  assert.equal(getCurrentSystemMessage(inherited)?.content, "UPSTREAM_FORCE", "dropping the own prompt reveals the tracked upstream force");

  const freshOptions = { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
  await beforeStart(events, freshOptions);
  result = { forcePrompt: "OWN_3", disabledTools: [] };
  const fresh = await contextWithSystem(events, [systemMessage("BASE"), userMessage("fresh")]);
  assert.equal(getCurrentSystemMessage(fresh)?.content, "OWN_3");
  assert.deepEqual(external, ["UPSTREAM_FORCE", "UPSTREAM_FORCE", "UPSTREAM_FORCE", undefined]);
});

test("preview retains upstream changes only against a captured request baseline", async () => {
  const events = new EventEmitter();
  const host = extensionApi(events, ["read"]);
  const pipeline = usePromptPipeline(host.pi);
  const writer = parsePersona("writer", "---\nmode: agent\ntools: read bash\n---\nWRITER");
  pipeline.setPersona(() => ({ persona: writer }));
  pipeline.setProfile({ load: () => ({ disabledTools: [] }) });

  const baseline = {
    cwd: "/workspace-a", sections: { baseline: "BASE" }, selectedTools: ["read", "bash"],
    contextFiles: [{ path: "/workspace-a/AGENTS.md", content: "OLD" }],
  } as unknown as PromptInputs;
  const request = structuredClone(baseline);
  await beforeStart(events, request);
  request.sections.upstream = "UPSTREAM";
  request.forceSystemPrompt = "UPSTREAM_PROMPT";
  await contextWithSystem(events, [systemMessage("BASE"), userMessage("hi")]);

  const same = pipeline.preview(structuredClone(baseline));
  assert.equal(same.cwd, "/workspace-a");
  assert.equal(same.sections.baseline, "BASE");
  assert.equal(same.sections.upstream, "UPSTREAM");
  assert.equal(same.forceSystemPrompt, "UPSTREAM_PROMPT");

  const moved = {
    cwd: "/workspace-b", sections: {}, selectedTools: ["read", "bash"],
    contextFiles: [{ path: "/workspace-b/AGENTS.md", content: "NEW" }],
  } as unknown as BuildSystemPromptOptions;
  const changed = pipeline.preview(moved);
  assert.equal(changed.cwd, "/workspace-b");
  assert.equal(changed.sections.baseline, undefined, "base sections from the captured baseline must not leak onto a changed host base");
  assert.equal(changed.sections.upstream, "UPSTREAM");
  assert.deepEqual(changed.contextFiles, [{ path: "/workspace-b/AGENTS.md", content: "NEW" }]);
  assert.equal(changed.forceSystemPrompt, undefined, "the opaque upstream prompt cannot survive changed structured inputs");

  pipeline.reset();
  const reset = pipeline.preview(moved);
  assert.equal(reset.sections.upstream, undefined);
  assert.equal(reset.forceSystemPrompt, undefined);
});

test("profile tool filtering masks request declarations without shrinking the tool universe", async () => {
  const events = new EventEmitter();
  const host = extensionApi(events, ["read", "write", "bash", "delegate"]);
  const pipeline = usePromptPipeline(host.pi);
  const writer = parsePersona("writer", "---\nmode: agent\ntools: read bash delegate\n---\nWRITER");
  const child = parsePersona("child", "---\nmode: subagent\ndescription: CHILD_DESC\n---\nCHILD");
  let disabled = ["bash"];
  pipeline.setPersona(() => ({ persona: writer, available: [child] }));
  pipeline.setProfile({
    load: () => ({ disabledTools: disabled }),
    finalize: async () => ({ disabledTools: disabled }),
  });

  const options = { cwd: "/workspace", sections: {}, selectedTools: ["read", "write", "bash", "delegate"] } as unknown as PromptInputs;
  await beforeStart(events, options);
  assert.deepEqual(options.selectedTools, ["read", "bash", "delegate"], "profile filtering must not rewrite the authoritative universe");
  assert.deepEqual(host.active(), ["read", "bash", "delegate"]);
  assert.equal(options.sections[SUBAGENTS_SECTION], "child: CHILD_DESC");

  const added = ["read", "bash", "delegate"].map((name) => ({ name, description: name }));
  const messages = [systemMessage("BASE", { toolsAdded: added }), userMessage("hi")];
  const request = await contextWithSystem(events, messages);
  assert.deepEqual(getCurrentSystemMessage(request)?.toolsAdded?.map((tool) => tool.name), ["read", "delegate"]);
  assert.deepEqual(getCurrentSystemMessage(messages)?.toolsAdded?.map((tool) => tool.name), ["read", "bash", "delegate"], "the transcript declarations stay intact");
  assert.match(toolCall(events, "bash")?.reason ?? "", /disabled by the active system prompt profile/);

  disabled = [];
  await beforeStart(events, { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash", "delegate"] });
  assert.equal(toolCall(events, "bash"), undefined);
  const restored = await contextWithSystem(events, messages);
  assert.deepEqual(getCurrentSystemMessage(restored)?.toolsAdded?.map((tool) => tool.name), ["read", "bash", "delegate"]);
});

test("subagent prompt advertising follows the effective delegate tool", () => {
  const host = extensionApi(new EventEmitter(), ["read", "bash", "delegate"]);
  const fixture = parsePersona("fixture", "---\nmode: agent\ntools: read bash delegate\n---\nFIXTURE");
  const child = parsePersona("child", "---\nmode: subagent\ndescription: CHILD_DESC\n---\nCHILD");
  const restricted = parsePersona("restricted", "---\nmode: agent\ntools: read\n---\nRESTRICTED");
  const base = () => ({ cwd: "/workspace", sections: {}, selectedTools: ["read", "bash", "delegate"] }) as unknown as BuildSystemPromptOptions;

  const allowed = assemblePromptInputs(host.pi, base(), { persona: { persona: fixture, available: [child] } });
  assert.equal(allowed.options.sections[SUBAGENTS_SECTION], "child: CHILD_DESC");

  const disabled = assemblePromptInputs(host.pi, base(), {
    persona: { persona: fixture, available: [child] },
    profile: { disabledTools: ["delegate"] },
  });
  assert.equal(disabled.options.sections[SUBAGENTS_SECTION], undefined);
  assert.deepEqual(disabled.options.selectedTools, ["read", "bash", "delegate"]);

  const hiddenOptions = base();
  hiddenOptions.hiddenTools = ["delegate"];
  const hidden = assemblePromptInputs(host.pi, hiddenOptions, { persona: { persona: fixture, available: [child] } });
  assert.equal(hidden.options.sections[SUBAGENTS_SECTION], undefined);

  const noDelegate = assemblePromptInputs(host.pi, base(), { persona: { persona: restricted, available: [child] } });
  assert.equal(noDelegate.options.sections[SUBAGENTS_SECTION], undefined);
});

test("unavailable persona keeps its pre-persona loadout for a later unrestricted persona", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-persona-baseline-");
  try {
    const branch = [{ type: "custom", customType: "golden-ratio:persona", data: { name: "writer" } }];
    const events = new EventEmitter();
    const commands = new Map<string, Command>();
    let active = ["read", "bash", "write"];
    let registeredTool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
    const pi = {
      events,
      on: events.on.bind(events),
      registerCommand: (name: string, command: Command) => { commands.set(name, command); },
      registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => { registeredTool = tool; },
      appendEntry: () => {},
      getActiveTools: () => [...active],
      setActiveTools: (tools: string[]) => { active = [...tools]; },
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: root, mode: "rpc", hasUI: true,
      ui: { notify: () => {}, setStatus: () => {}, select: async () => undefined, input: async () => undefined },
      sessionManager: { getBranch: () => branch },
    } as unknown as ExtensionContext & ExtensionCommandContext;
    agents(pi);
    assert.ok(registeredTool);
    await mkdir(join(root, "agents"), { recursive: true });
    const start = events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
    await start({ reason: "startup" }, ctx);
    assert.deepEqual(active, [], "an unavailable persona fails closed");
    await writeFile(join(root, "agents", "writer.md"), "---\nmode: agent\n---\nWRITER\n");
    await commands.get("persona")!.handler("", ctx);
    assert.deepEqual(active, ["read", "bash", "write"], "the unavailable persona captured the pre-persona baseline");
    active = ["read"];
    await commands.get("persona")!.handler("none", ctx);
    assert.deepEqual(active, ["read"], "clearing an unrestricted persona must not replay a stale baseline");
  } finally {
    await restore();
  }
});
