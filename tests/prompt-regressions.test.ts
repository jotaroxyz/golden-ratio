import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentSystemPrompt, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type BuildSystemPromptOptions, type ContextWithSystemEvent, type ExtensionAPI,
  type ExtensionCommandContext, type ExtensionContext, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import agents from "../agents/index.ts";
import { parsePersona } from "../agents/personas.ts";
import { PERSONA_SECTION } from "../agents/policy.ts";
import { updateSection } from "../config.ts";
import { usePromptPipeline, type PromptInputs } from "../prompt.ts";
import { loadConfig } from "../system-prompt/config.ts";
import { capturePrompt } from "../system-prompt/host.ts";
import { compose } from "../system-prompt/engine.js";
import type { PromptConfig } from "../system-prompt/model.ts";
import { createPromptProfileAdapter } from "../system-prompt/profile.ts";
import systemPrompt from "../system-prompt/index.ts";
import { isolateAgentDir, isolated } from "./isolate.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type BeforeHook = (event: { systemPromptOptions: BuildSystemPromptOptions & { sections?: Record<string, string> } }, ctx: ExtensionContext) => unknown;
type ContextHook = (event: { type: "context_with_system"; messages: ContextWithSystemEvent["messages"] }, ctx: ExtensionContext) => unknown;
type ToolHook = (event: { toolName: string; input: Record<string, unknown> }) => { block: boolean; reason: string } | undefined;

function extensionApi(emitter: EventEmitter, initialTools: string[]) {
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

async function beforeStart(events: EventEmitter, options: PromptInputs, ctx: ExtensionContext = {} as ExtensionContext): Promise<void> {
  for (const listener of [...events.listeners("before_agent_start")]) {
    await (listener as BeforeHook)({ systemPromptOptions: options }, ctx);
  }
}

async function contextWithSystem(events: EventEmitter, messages: ContextWithSystemEvent["messages"], ctx: ExtensionContext = {} as ExtensionContext): Promise<ContextWithSystemEvent["messages"]> {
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

function rawConfig(raw: string, disabledTools: string[] = []): PromptConfig {
  return {
    version: 2, enabled: true, active: "custom",
    profiles: [{
      id: "custom", name: "Custom", mode: "raw", raw, blocks: [],
      includeNew: false, interpolate: false, variables: {}, disabledTools,
    }],
  };
}

test("tool loadout survives upstream handler order and panel baseline shifts", async () => {
  for (const pipelineFirst of [true, false]) {
    for (const mode of ["setActive", "edit-remove", "edit-add"] as const) {
      const target = mode === "edit-add" ? ["read", "bash", "write"] : ["read"];
      const events = new EventEmitter();
      const host = extensionApi(events, ["read", "bash"]);
      const upstream = (event: { systemPromptOptions: BuildSystemPromptOptions }) => {
        if (mode === "setActive") host.pi.setActiveTools(["read"]);
        else event.systemPromptOptions.selectedTools = [...target];
      };
      if (!pipelineFirst) events.on("before_agent_start", upstream);
      const pipeline = usePromptPipeline(host.pi);
      if (pipelineFirst) events.on("before_agent_start", upstream);
      const ctx = {
        getSystemPromptOptions: () => ({ cwd: "/workspace", sections: {}, selectedTools: host.active() }),
      } as unknown as ExtensionContext;
      const options = { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
      const initial = options.selectedTools;
      await beforeStart(events, options, ctx);
      if (mode === "setActive") {
        assert.deepEqual(host.active(), ["read"], `${pipelineFirst ? "pipeline-first" : "upstream-first"} setActive keeps the loadout`);
        if (pipelineFirst) {
          assert.equal(options.selectedTools, initial, "without a persona restriction an untouched request stays untouched");
          options.selectedTools = [...host.active()]; // the SDK adopts the live loadout when no option edit was made
        } else {
          assert.deepEqual(options.selectedTools, ["read"]);
        }
      } else {
        assert.deepEqual(options.selectedTools, target);
        if (pipelineFirst) assert.deepEqual(host.active(), ["read", "bash"], "a late option edit is left for the SDK to apply");
        else assert.deepEqual(host.active(), target, "the pipeline pushes an explicit edit it observes");
        host.pi.setActiveTools([...options.selectedTools]); // the SDK applies explicit option edits after handlers
      }
      assert.deepEqual(host.active(), target);
      const preview = pipeline.preview({ cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"] });
      assert.deepEqual(preview.selectedTools, target, `${pipelineFirst ? "pipeline-first" : "upstream-first"} ${mode} preview`);
    }
  }
});

test("a deleted persona followed by a failed /persona clears the previous run and disabled tools", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-persona-failure-");
  try {
    await mkdir(join(root, "agents"), { recursive: true });
    await writeFile(join(root, "agents", "writer.md"), "---\nmode: agent\ntools: read bash\n---\nWRITER\n");
    const branch = [{ type: "custom", customType: "golden-ratio:persona", data: { name: "writer" } }];
    const events = new EventEmitter();
    const commands = new Map<string, Command>();
    const notifications: string[] = [];
    let active = ["read", "bash", "write"];
    const pi = {
      events,
      on: events.on.bind(events),
      registerCommand: (name: string, command: Command) => { commands.set(name, command); },
      registerTool: () => {},
      appendEntry: () => {},
      getActiveTools: () => [...active],
      setActiveTools: (tools: string[]) => { active = [...tools]; },
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: root, mode: "rpc", hasUI: true,
      ui: { notify: (message: string) => { notifications.push(message); }, setStatus: () => {}, select: async () => undefined, input: async () => undefined },
      sessionManager: { getBranch: () => branch },
    } as unknown as ExtensionContext & ExtensionCommandContext;
    const pipeline = usePromptPipeline(pi);
    pipeline.setProfile({
      load: () => ({ disabledTools: ["bash"] }),
      finalize: async () => ({ disabledTools: ["bash"] }),
    });
    agents(pi);
    const start = events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
    await start({ reason: "startup" }, ctx);

    await beforeStart(events, { cwd: root, sections: {}, selectedTools: [...active] }, ctx);
    const messages = [systemMessage("BASE", { toolsAdded: [{ name: "read" }, { name: "bash" }] }), userMessage("one")];
    const masked = await contextWithSystem(events, messages, ctx);
    assert.deepEqual(getCurrentSystemMessage(masked)?.toolsAdded?.map((tool) => tool.name), ["read"]);
    assert.match(toolCall(events, "bash")?.reason ?? "", /disabled by the active system prompt profile/);

    await rm(join(root, "agents", "writer.md"));
    await commands.get("persona")!.handler("writer", ctx);
    assert.ok(notifications.some((message) => message.includes("unknown main persona: writer")));
    const failed = { cwd: root, sections: {}, selectedTools: [...active] } as PromptInputs;
    await assert.rejects(() => beforeStart(events, failed, ctx), /main persona is unavailable: writer/);

    const after = await contextWithSystem(events, messages, ctx);
    assert.equal(after, messages, "context_with_system must no-op without a successful run");
    assert.deepEqual(getCurrentSystemMessage(after)?.toolsAdded?.map((tool) => tool.name), ["read", "bash"]);
    assert.doesNotMatch(toolCall(events, "bash")?.reason ?? "", /disabled by the active system prompt profile/);
  } finally {
    await restore();
  }
});

test("preview keeps late upstream selectedTools edits and persona ownership aligned with finalization", async () => {
  const events = new EventEmitter();
  const host = extensionApi(events, ["read", "bash"]);
  const pipeline = usePromptPipeline(host.pi);
  const writer = parsePersona("writer", "---\nmode: agent\ntools: read\n---\nWRITER");
  pipeline.setPersona(() => ({ persona: writer }));
  let finalized: string[] | undefined;
  pipeline.setProfile({
    load: () => ({ disabledTools: [] }),
    finalize: async ({ options }) => {
      finalized = [...(options.selectedTools ?? [])];
      return { disabledTools: [] };
    },
  });
  events.on("before_agent_start", (event: { systemPromptOptions: BuildSystemPromptOptions }) => {
    event.systemPromptOptions.selectedTools = ["bash"];
  });
  const baseline = { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
  const request = structuredClone(baseline);
  await beforeStart(events, request);
  assert.deepEqual(request.selectedTools, ["bash"]);
  assert.deepEqual(host.active(), ["read"]);

  const preview = pipeline.preview(structuredClone(baseline));
  assert.deepEqual(preview.selectedTools, ["read"]);
  assert.match(preview.sections[PERSONA_SECTION] ?? "", /WRITER/);
  await contextWithSystem(events, [systemMessage("BASE"), userMessage("x")]);
  assert.deepEqual(finalized, ["read"]);

  const events2 = new EventEmitter();
  const host2 = extensionApi(events2, ["read", "bash"]);
  const pipeline2 = usePromptPipeline(host2.pi);
  let finalized2: string[] | undefined;
  pipeline2.setProfile({
    load: () => ({ disabledTools: [] }),
    finalize: async ({ options }) => {
      finalized2 = [...(options.selectedTools ?? [])];
      return { disabledTools: [] };
    },
  });
  events2.on("before_agent_start", (event: { systemPromptOptions: BuildSystemPromptOptions }) => {
    event.systemPromptOptions.selectedTools = ["read"];
  });
  const baseline2 = { cwd: "/workspace", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
  const request2 = structuredClone(baseline2);
  await beforeStart(events2, request2);
  assert.deepEqual(request2.selectedTools, ["read"]);
  await contextWithSystem(events2, [systemMessage("BASE"), userMessage("y")]);
  assert.deepEqual(finalized2, ["read"]);
  assert.deepEqual(pipeline2.preview(structuredClone(baseline2)).selectedTools, ["read"]);
});

test("CRLF inputs are canonicalized identically for runtime composition and preview capture", async () => {
  await isolated("golden-ratio-crlf-", async (root) => {
    const config: PromptConfig = {
      version: 2, enabled: true, active: "custom",
      profiles: [{
        id: "custom", name: "Custom", mode: "blocks", raw: "",
        blocks: [
          { id: "custom", name: "Custom", source: null, enabled: true, text: "CUSTOM_LINE" },
          { id: "extension_notes", name: "Extension notes", source: "extension_notes", enabled: true, text: null },
          { id: "project_context", name: "Project context", source: "project_context", enabled: true, text: null },
          { id: "skills", name: "Skills", source: "skills", enabled: true, text: null },
        ],
        includeNew: false, interpolate: false, variables: {}, disabledTools: [],
      }],
    };
    await updateSection("system-prompt", () => ({ config, history: [] }));
    const events = new EventEmitter();
    const host = extensionApi(events, ["read", "bash"]);
    const pipeline = usePromptPipeline(host.pi);
    const applied: string[] = [];
    pipeline.setProfile(createPromptProfileAdapter({ onApplied: (entry) => { applied.push(entry.prompt); } }));
    const ctx = { cwd: root, model: { id: "mock\r\nmodel", provider: "fixture\rprovider", contextWindow: 1000 } } as unknown as ExtensionContext;
    const baseline = {
      cwd: root,
      sections: { extension_notes: "NOTE_A\r\nNOTE_B\rNOTE_C" },
      appendSystemPrompt: "ADDENDUM_A\r\nADDENDUM_B",
      contextFiles: [{ path: "/workspace/AGENTS.md", content: "RULE_1\r\nRULE_2\rRULE_3" }],
      skills: [{ name: "skill-a", description: "SKILL_1\r\nSKILL_2\rSKILL_3", filePath: "/skills/skill-a.md" }],
      selectedTools: ["read", "bash"],
      toolSnippets: { read: "READ_SNIPPET\r\nSECOND\rTHIRD" },
      toolGuidelines: { read: ["GUIDE_1\r\nGUIDE_2\rGUIDE_3"] },
      promptGuidelines: ["PROMPT_RULE_1\r\nPROMPT_RULE_2"],
    } as unknown as PromptInputs;
    const request = structuredClone(baseline);
    await beforeStart(events, request, ctx);
    const runtime = await contextWithSystem(events, [systemMessage("BASE"), userMessage("runtime")], ctx);
    const runtimeContent = getCurrentSystemMessage(runtime)?.content;
    const runtimePrompt = typeof runtimeContent === "string" ? runtimeContent : "";
    assert.match(runtimePrompt, /CUSTOM_LINE/);
    assert.match(runtimePrompt, /NOTE_A\nNOTE_B\nNOTE_C/);
    assert.equal(runtimePrompt.includes("\r"), false);
    assert.equal(applied.at(-1), runtimePrompt);

    const previewInputs = pipeline.preview(structuredClone(baseline));
    const previewSnapshot = await capturePrompt(previewInputs, { model: ctx.model });
    assert.equal(previewSnapshot.defaultPrompt.includes("\r"), false);
    assert.ok(previewSnapshot.sources.every((source) => !source.text.includes("\r")));
    assert.deepEqual(previewSnapshot.files, [{ path: "/workspace/AGENTS.md", content: "RULE_1\nRULE_2\nRULE_3" }]);
    assert.equal(previewSnapshot.skills[0]?.description, "SKILL_1\nSKILL_2\nSKILL_3");
    assert.equal(previewSnapshot.toolSnippets?.read, "READ_SNIPPET\nSECOND\nTHIRD");
    assert.deepEqual(previewSnapshot.toolGuidelines?.read, ["GUIDE_1\nGUIDE_2\nGUIDE_3"]);
    assert.deepEqual(previewSnapshot.promptGuidelines, ["PROMPT_RULE_1\nPROMPT_RULE_2"]);
    const loaded = await loadConfig();
    const previewPrompt = compose(loaded.config.profiles[0]!, previewSnapshot).prompt;
    assert.equal(previewPrompt, runtimePrompt, "runtime and preview must be byte-identical");
  });
});

test("corrupt config fallback replaces stale applied profile state with the native or forced prompt", async () => {
  await isolated("golden-ratio-corrupt-profile-", async (root) => {
    await updateSection("system-prompt", () => ({ config: rawConfig("CUSTOM_PROMPT"), history: [] }));
    const events = new EventEmitter();
    const host = extensionApi(events, ["read", "bash"]);
    const pipeline = usePromptPipeline(host.pi);
    const applied: { profile: string | null; prompt: string }[] = [];
    pipeline.setProfile(createPromptProfileAdapter({
      onApplied: (entry) => { applied.push({ profile: entry.profile, prompt: entry.prompt }); },
    }));
    const ctx = { cwd: root, model: { id: "mock", provider: "fixture", contextWindow: 1000 } } as unknown as ExtensionContext;
    const options = () => ({
      cwd: root, sections: { native_notes: "NATIVE\r\nLINE" }, selectedTools: ["read", "bash"],
    }) as unknown as PromptInputs;
    await beforeStart(events, options(), ctx);
    const ok = await contextWithSystem(events, [systemMessage("BASE"), userMessage("ok")], ctx);
    assert.equal(getCurrentSystemMessage(ok)?.content, "CUSTOM_PROMPT");
    assert.deepEqual(applied.at(-1), { profile: "Custom", prompt: "CUSTOM_PROMPT" });

    await writeFile(join(root, "golden-ratio", "config.json"), "{broken");
    await beforeStart(events, options(), ctx);
    const messages = [systemMessage("BASE"), userMessage("fallback")];
    const fallback = await contextWithSystem(events, messages, ctx);
    assert.equal(fallback, messages);
    const native = applied.at(-1)!;
    assert.equal(native.profile, null);
    assert.match(native.prompt, /NATIVE\nLINE/);
    assert.equal(native.prompt.includes("\r"), false);
    assert.notEqual(native.prompt, "CUSTOM_PROMPT");
    assert.equal(toolCall(events, "bash"), undefined);

    const forcedOptions = options();
    forcedOptions.forceSystemPrompt = "UPSTREAM_FORCE\r\nLINE";
    await beforeStart(events, forcedOptions, ctx);
    const forced = await contextWithSystem(events, [systemMessage("BASE"), userMessage("forced")], ctx);
    assert.equal(getCurrentSystemMessage(forced)?.content, "UPSTREAM_FORCE\nLINE");
    assert.deepEqual(applied.at(-1), { profile: null, prompt: "UPSTREAM_FORCE\nLINE" });
  });
});

function editorUrl(session: AgentSession): string {
  const message = session.messages.findLast((item) => item.role === "custom" && item.customType === "system-prompt");
  assert.ok(message?.role === "custom" && typeof message.content === "string");
  return message.content;
}

const editorToken = (editor: string): string => new URLSearchParams(new URL(editor).hash.replace(/^#/, "")).get("token") ?? "";
const editorEndpoint = (editor: string, path: string): string => {
  const base = new URL(editor);
  base.hash = "";
  base.search = "";
  return new URL(path, base).href;
};

test("real SDK native prompt and preview snapshot are byte-identical for CRLF inputs", { timeout: 15000 }, async () => {
  await isolated("golden-ratio-sdk-crlf-", async (root) => {
    const requests: string[] = [];
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{ id: "mock", name: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 128 }],
      streamSimple(model, context) {
        requests.push(getCurrentSystemPrompt(context.messages));
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", timestamp: Date.now(),
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const settingsManager = SettingsManager.inMemory({ packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } });
    const resources = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noContextFiles: true,
      extensionFactories: [
        (pi) => {
          pi.on("before_agent_start", (event) => {
            event.systemPromptOptions.sections.crlf_section = "SECTION_A\r\nSECTION_B";
            event.systemPromptOptions.toolSnippets = { ...event.systemPromptOptions.toolSnippets, read: "READ_SNIPPET\r\nSECOND\rTHIRD" };
            event.systemPromptOptions.toolGuidelines = { ...event.systemPromptOptions.toolGuidelines, read: ["GUIDE_1\r\nGUIDE_2"] };
            event.systemPromptOptions.promptGuidelines = ["PROMPT_RULE_1\r\nPROMPT_RULE_2"];
          });
        },
        systemPrompt,
      ],
      agentsFilesOverride: () => ({ agentsFiles: [{ path: join(root, "AGENTS.md"), content: "RULE_1\r\nRULE_2\rRULE_3" }] }),
      appendSystemPromptOverride: () => ["ADDENDUM_1\r\nADDENDUM_2"],
    });
    await resources.reload();
    assert.deepEqual(resources.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, resourceLoader: resources, modelRuntime: runtime, model: runtime.getModel("fixture", "mock")!,
      thinkingLevel: "off", settingsManager, sessionManager: SessionManager.inMemory(root),
    });
    try {
      await session.bindExtensions({ mode: "json" });
      await session.prompt("/system-prompt");
      const url = editorUrl(session);
      await session.prompt("crlf default");
      const prompt = requests.at(-1)!;
      assert.match(prompt, /RULE_1\nRULE_2\nRULE_3/);
      assert.match(prompt, /SECTION_A\nSECTION_B/);
      assert.match(prompt, /READ_SNIPPET\nSECOND\nTHIRD/);
      assert.match(prompt, /GUIDE_1\nGUIDE_2/);
      assert.match(prompt, /PROMPT_RULE_1\nPROMPT_RULE_2/);
      assert.match(prompt, /ADDENDUM_1\nADDENDUM_2/);
      assert.equal(prompt.includes("\r"), false);
      const response = await fetch(editorEndpoint(url, "/api/state"), { headers: { Authorization: `Bearer ${editorToken(url)}` }, signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      const state = await response.json() as { config: PromptConfig; snapshot: Awaited<ReturnType<typeof capturePrompt>> };
      assert.equal(state.snapshot.defaultPrompt, prompt);
      assert.ok(state.snapshot.sources.every((source) => !source.text.includes("\r")));
      assert.equal(state.snapshot.toolSnippets?.read, "READ_SNIPPET\nSECOND\nTHIRD");
      assert.equal(state.snapshot.defaultPrompt.includes("\r"), false);
      assert.equal(compose(state.config.profiles.find((profile) => profile.id === state.config.active)!, state.snapshot).prompt, prompt);
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  });
});
