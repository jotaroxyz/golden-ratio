import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isolateAgentDir } from "./isolate.ts";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { parsePersona } from "../agents/personas.ts";
import { updateSection } from "../config.ts";
import { blockedToolReason, isOwnExtension, personaPromptSection, personaToolSelection, PERSONA_SECTION, SUBAGENT_NOTE, SUBAGENTS_SECTION } from "../agents/policy.ts";
import { Subagents } from "../agents/subagents.ts";
import { assemblePromptInputs, usePromptPipeline, type PromptInputs } from "../prompt.ts";
import { WAKE } from "../session.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type BeforeStartHook = (event: { systemPromptOptions: PromptInputs }, context: ExtensionContext) => unknown;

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

function promptHost(root: string, activeTools: string[] = ["read", "write"]): PromptHost {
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
      select: async () => undefined,
      input: async () => undefined,
    },
    sessionManager: { getBranch: () => [] },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  return { pi, events, commands, pushed, entries, notifications, active: () => [...active], context };
}

async function beforeAgentStart(events: EventEmitter, options: PromptInputs, context: ExtensionContext): Promise<void> {
  for (const listener of events.listeners("before_agent_start")) {
    const result = (listener as BeforeStartHook)({ systemPromptOptions: options }, context);
    if (result instanceof Promise) await result;
  }
}

test("child and main persona composition share pipeline selection, section text, and subagent policy", async () => {
  const child = parsePersona("worker", "---\ndescription: WORKER_DESC\nmode: all\ntools: read bash(echo) delegate\n---\nCHILD_PERSONA");
  const main = parsePersona("lead", "---\ndescription: LEAD_DESC\n---\nMAIN_PERSONA");
  assert.equal(personaToolSelection(main, false), undefined);
  const childTools = personaToolSelection(child, true);
  assert.deepEqual(childTools, ["read", "bash"]);
  assert.deepEqual(personaToolSelection(child, false), ["read", "bash", "delegate"]);

  const childHost = promptHost("/unused", ["read", "write", "delegate"]);
  usePromptPipeline(childHost.pi).setPersona(() => ({ persona: child, subagent: true }));
  const childOptions = { cwd: "/unused", sections: {}, selectedTools: ["read", "write", "delegate"] } as unknown as PromptInputs;
  await beforeAgentStart(childHost.events, childOptions, childHost.context);
  assert.equal(childOptions.sections[PERSONA_SECTION], personaPromptSection(child, SUBAGENT_NOTE, childTools));
  assert.equal(childOptions.sections[SUBAGENTS_SECTION], undefined);
  assert.deepEqual(childOptions.selectedTools, childTools);
  assert.deepEqual(childHost.active(), childTools);

  const directHost = promptHost("/unused", ["read", "write", "delegate"]);
  const directOptions = { cwd: "/unused", sections: {}, selectedTools: ["read", "write", "delegate"] } as unknown as PromptInputs;
  const direct = assemblePromptInputs(directHost.pi, directOptions, { persona: { persona: child, subagent: true } });
  assert.deepEqual(direct.options.sections, childOptions.sections);
  assert.deepEqual(direct.selectedTools, childOptions.selectedTools);
  assert.deepEqual(direct.activeTools, childHost.active());

  const mainHost = promptHost("/unused", ["read", "write", "delegate"]);
  usePromptPipeline(mainHost.pi).setPersona(() => ({ persona: main, available: [child] }));
  const mainOptions = { cwd: "/unused", sections: {}, selectedTools: ["read", "write", "delegate"] } as unknown as PromptInputs;
  await beforeAgentStart(mainHost.events, mainOptions, mainHost.context);
  assert.equal(mainOptions.sections[PERSONA_SECTION], personaPromptSection(main));
  assert.equal(mainOptions.sections[SUBAGENTS_SECTION], "worker: WORKER_DESC");
  assert.deepEqual(mainOptions.selectedTools, ["read", "write", "delegate"]);
  assert.deepEqual(mainHost.active(), ["read", "write", "delegate"]);

  assert.equal(blockedToolReason(child, "delegate", {}, true), "subagents cannot delegate");
  assert.equal(blockedToolReason(child, "subagent", {}, true), "subagents cannot delegate");
  assert.equal(blockedToolReason(child, "delegate", {}, false), undefined);
  assert.equal(blockedToolReason(child, "bash", { command: "echo ok" }, true), undefined);
  assert.match(blockedToolReason(child, "bash", { command: "ls" }, true) ?? "", /bash command is not allowed/);
  assert.match(blockedToolReason(child, "write", {}, true) ?? "", /not allowed by this persona/);
});

test("real child sessions keep shared persona/tool selection and filter WAKE custom messages", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-seams-child-");
  let agents: Subagents | undefined;
  try {
    const requests: { prompt: string; tools: string[]; wake: boolean; roles: string[] }[] = [];
    const fixtureUsage = () => ({
      input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{
        id: "mock", name: "mock", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
      }],
      streamSimple(model, context) {
        const messages = context.messages as unknown as readonly { role: string; customType?: string }[];
        requests.push({
          prompt: getCurrentSystemPrompt(context.messages),
          tools: getCurrentTools(context.messages).map((tool) => tool.name),
          wake: messages.some((message) => message.role === "custom" && message.customType === WAKE),
          roles: messages.map((message) => message.role),
        });
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }],
          api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", usage: fixtureUsage(), timestamp: Date.now(),
        };
        queueMicrotask(() => {
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const model = runtime.getModel("fixture", "mock");
    assert.ok(model);
    const settingsManager = SettingsManager.inMemory({
      packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    });
    const parentManager = SessionManager.create(root, root);
    const context = {
      cwd: root,
      sessionManager: parentManager,
      model,
      thinkingLevel: "off",
      modelRegistry: {
        getRegisteredProviderIds: () => ["fixture"],
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
      },
      isProjectTrusted: () => false,
      abort: () => {},
    } as unknown as ExtensionContext;
    const pi = {
      getSettings: () => settingsManager.getSettings(),
      appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
    } as unknown as ExtensionAPI;
    agents = new Subagents(pi, () => context);
    const childPersona = parsePersona("worker", "---\nmode: all\ntools: read bash(echo) delegate\n---\nCHILD_PERSONA");
    const expectedTools = personaToolSelection(childPersona, true);
    assert.ok(expectedTools);
    const expectedSection = personaPromptSection(childPersona, SUBAGENT_NOTE, expectedTools);

    const result = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [childPersona]);
    assert.equal(result.status, "done");
    assert.equal(result.persona, "worker");
    assert.equal(requests.length, 1);
    const firstRequest = requests[0]!;
    assert.ok(firstRequest.prompt.includes(expectedSection), "child prompt must embed the shared persona composition");
    assert.deepEqual([...firstRequest.tools].sort(), [...expectedTools].sort());
    assert.ok(!firstRequest.tools.includes("delegate"));

    const woke = await agents.delegate({ id: "a" }, [childPersona]);
    assert.equal(woke.status, "done");
    assert.equal(requests.length, 2);
    const wakeRequest = requests[1]!;
    assert.equal(wakeRequest.wake, false, "WAKE custom messages stay out of the provider context");
    assert.ok(wakeRequest.roles.every((role) => role !== "custom"));
    assert.deepEqual([...wakeRequest.tools].sort(), [...expectedTools].sort());

    const child = agents.list().find((item) => item.id === "a");
    assert.ok(child);
    const session = child.session;
    assert.ok(session);
    const sessionTools = session.getAllTools().map((tool) => tool.name);
    assert.ok(!sessionTools.includes("delegate"));
    assert.ok(!sessionTools.includes("subagent"));
  } finally {
    await agents?.close();
    await restore();
  }
});

test("real child sessions apply the active system-prompt profile and its disabled tools", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-child-profile-");
  let agents: Subagents | undefined;
  try {
    const requests: { prompt: string; tools: string[] }[] = [];
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{
        id: "mock", name: "mock", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
      }],
      streamSimple(model, context) {
        requests.push({
          prompt: getCurrentSystemPrompt(context.messages),
          tools: getCurrentTools(context.messages).map((tool) => tool.name),
        });
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }],
          api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", timestamp: Date.now(),
          usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const model = runtime.getModel("fixture", "mock");
    assert.ok(model);
    const settingsManager = SettingsManager.inMemory({
      packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    });
    const parentManager = SessionManager.create(root, root);
    const context = {
      cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
      modelRegistry: {
        getRegisteredProviderIds: () => ["fixture"],
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
      },
      isProjectTrusted: () => false,
      abort: () => {},
    } as unknown as ExtensionContext;
    const pi = {
      getSettings: () => settingsManager.getSettings(),
      appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
    } as unknown as ExtensionAPI;
    await updateSection("system-prompt", () => ({
      config: {
        version: 2, enabled: true, active: "custom",
        profiles: [{
          id: "custom", name: "Custom", mode: "raw", raw: "PROFILE\n{{section:golden_ratio_persona}}", blocks: [],
          includeNew: false, interpolate: true, variables: {}, disabledTools: ["read"],
        }],
      },
    }));
    agents = new Subagents(pi, () => context);
    const childPersona = parsePersona("worker", "---\nmode: all\ntools: read bash(echo)\n---\nCHILD_PERSONA");
    const result = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [childPersona]);
    assert.equal(result.status, "done");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.prompt, `PROFILE\n<golden_ratio_persona>\n${personaPromptSection(childPersona, SUBAGENT_NOTE, ["bash"])}\n</golden_ratio_persona>`);
    assert.deepEqual(requests[0]!.tools, ["bash"]);
  } finally {
    await agents?.close();
    await restore();
  }
});

test("child sessions inherit parent resolved resources, extensions, skills, and tool restrictions", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-child-inherit-");
  let agents: Subagents | undefined;
  let parent: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    let prompt = "";
    let tools: string[] = [];
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{
        id: "mock", name: "mock", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
      }],
      streamSimple(model, context) {
        prompt = getCurrentSystemPrompt(context.messages);
        tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }],
          api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now(),
        };
        queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const model = runtime.getModel("fixture", "mock");
    assert.ok(model);
    const hookPackage = join(root, "hook-package");
    await mkdir(join(hookPackage, "extensions"), { recursive: true });
    const hookExtension = join(hookPackage, "extensions", "hook-only.ts");
    const shutdownMarker = join(root, "child-shutdown.txt");
    await writeFile(hookExtension, [
      'import { appendFileSync } from "node:fs";',
      "export default function hook(pi: any) {",
      '  pi.on("before_agent_start", (event: any) => { event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, hook: "HOOK_MARK" }; });',
      `  pi.on("session_shutdown", (event: any) => { appendFileSync(${JSON.stringify(shutdownMarker)}, event.reason + "\\n"); });`,
      "}",
    ].join("\n"));
    await writeFile(join(hookPackage, "package.json"), JSON.stringify({
      name: "hook-package", pi: { extensions: ["./extensions/hook-only.ts"] },
    }));
    const settingsManager = SettingsManager.inMemory({
      packages: [hookPackage], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    });
    await writeFile(join(root, "AGENTS.md"), "SECRET_PARENT_CONTEXT");
    const skillDir = join(root, "skills", "parent-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: parent-skill\ndescription: PARENT_SKILL_DESCRIPTION\n---\nSKILL_BODY");
    const promptDir = join(root, "prompts");
    await mkdir(promptDir, { recursive: true });
    await writeFile(join(promptDir, "review.md"), "---\ndescription: REVIEW_DESCRIPTION\n---\nREVIEW_TEMPLATE");
    const hostExtension = join(root, "host-extension.ts");
    await writeFile(hostExtension, [
      'import { Type } from "typebox";',
      "export default function host(pi: any) {",
      '  pi.registerTool({ name: "host_tool", label: "Host", description: "host tool", parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: "host" }], details: {} }; } });',
      "}",
    ].join("\n"));
    const parentResources = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noContextFiles: true,
      extensionFactories: [
        { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
        createCodemodeExtension(),
      ],
      additionalExtensionPaths: [hostExtension], additionalSkillPaths: [join(root, "skills")],
      additionalPromptTemplatePaths: [promptDir],
    });
    await parentResources.reload();
    assert.deepEqual(parentResources.getExtensions().errors, []);
    assert.ok(parentResources.getSkills().skills.some((skill) => skill.name === "parent-skill"));
    const parentManager = SessionManager.create(root, root);
    const { session: parentSession } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime: runtime, model, thinkingLevel: "off", settingsManager,
      resourceLoader: parentResources, sessionManager: parentManager,
      tools: ["read", "bash", "host_tool", "codemode", "tool_search"], excludeTools: ["bash"],
    });
    parent = parentSession;
    const errors: string[] = [];
    await parent.bindExtensions({ mode: "json", onError: (error) => errors.push(error.error) });
    const context = {
      cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
      modelRegistry: {
        getRegisteredProviderIds: () => ["fixture"],
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
      },
      isProjectTrusted: () => false,
      abort: () => {},
    } as unknown as ExtensionContext;
    const beforeStart: ((event: unknown) => unknown)[] = [];
    const pi = {
      getSettings: () => settingsManager.getSettings(),
      appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
      getAllTools: () => parentSession.getAllTools(),
      getActiveTools: () => parentSession.getActiveToolNames(),
      getCommands: () => [
        ...parentSession.extensionRunner.getRegisteredCommands().map((command) => ({
          name: command.invocationName, description: command.description, source: "extension", sourceInfo: command.sourceInfo,
        })),
        ...parentSession.promptTemplates.map((template) => ({
          name: template.name, description: template.description, source: "prompt", sourceInfo: template.sourceInfo,
        })),
        ...parentResources.getSkills().skills.map((skill) => ({
          name: `skill:${skill.name}`, description: skill.description, source: "skill", sourceInfo: skill.sourceInfo,
        })),
      ],
      on: (event: string, handler: (value: unknown) => unknown) => { if (event === "before_agent_start") beforeStart.push(handler); },
    } as unknown as ExtensionAPI;
    agents = new Subagents(pi, () => context);
    const parentOptions = parentSession.extensionRunner.createCommandContext().getSystemPromptOptions();
    for (const handler of beforeStart) await handler({ type: "before_agent_start", prompt: "", systemPromptOptions: parentOptions });
    const persona = parsePersona("worker", "---\nmode: all\ntools: read bash host_tool codemode\n---\nCHILD");
    const result = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona]);
    assert.equal(result.status, "done");
    assert.ok(prompt.includes("PARENT_SKILL_DESCRIPTION"), "child should inherit the parent skill set");
    assert.ok(prompt.includes("HOOK_MARK"), "child should load hook-only package extensions");
    assert.ok(!prompt.includes("SECRET_PARENT_CONTEXT"), "child must keep the parent noContextFiles restriction");
    assert.deepEqual(new Set(tools), new Set(["read", "host_tool", "codemode"]));
    const child = agents.list()[0]!;
    const extensionPaths = child.session!.resourceLoader.getExtensions().extensions.map((extension) => extension.resolvedPath);
    assert.ok(extensionPaths.includes(hostExtension), "child should load the parent host extension");
    assert.ok(extensionPaths.includes(hookExtension), "child should load hook-only package extensions");
    assert.ok(extensionPaths.includes("<inline:1>"), "child should preserve parent inline extension ownership");
    assert.ok(extensionPaths.includes("builtin:tool-search"), "child should preserve parent built-in extension ownership");
    assert.ok(extensionPaths.every((path) => !isOwnExtension(path)));
    assert.ok(child.session!.promptTemplates.some((template) => template.name === "review"), "child should inherit prompt templates");
    assert.deepEqual(errors, []);
    await agents.close();
    agents = undefined;
    assert.ok(existsSync(shutdownMarker), "closing children should notify inherited session_shutdown handlers");
    assert.match(readFileSync(shutdownMarker, "utf8"), /quit/);
  } finally {
    await agents?.close();
    parent?.dispose();
    await restore();
  }
});

test("real child sessions apply qol shell tweaks", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-child-shellqol-");
  let agents: Subagents | undefined;
  try {
    type RequestTool = { name: string; parameters?: { properties?: { timeout?: { description?: string } } } };
    const requests: { timeout: string; result?: string }[] = [];
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{
        id: "mock", name: "mock", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
      }],
      streamSimple(model, context) {
        const bash = (getCurrentTools(context.messages) as unknown as RequestTool[]).find((tool) => tool.name === "bash");
        const timeout = bash?.parameters?.properties?.timeout?.description ?? "";
        const last = context.messages.at(-1);
        const stream = createAssistantMessageEventStream();
        const usage = {
          input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        if (last?.role === "toolResult") {
          const text = last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
          requests.push({ timeout, result: text });
          const message: AssistantMessage = {
            role: "assistant", content: [{ type: "text", text: "done" }],
            api: model.api, provider: model.provider, model: model.id,
            stopReason: "stop", usage, timestamp: Date.now(),
          };
          queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
          return stream;
        }
        requests.push({ timeout });
        const command = `printf '\\033[32mDownloading 10%%\\rDownloading 100%%\\033[0m\\n\\033[31mWARN\\033[0m\\nWARN\\n'`;
        const message: AssistantMessage = {
          role: "assistant",
          content: [{ type: "toolCall", id: "shell-tweak", name: "bash", arguments: { cmd: command } }],
          api: model.api, provider: model.provider, model: model.id,
          stopReason: "toolUse", usage, timestamp: Date.now(),
        };
        queueMicrotask(() => { stream.push({ type: "done", reason: "toolUse", message }); stream.end(message); });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const model = runtime.getModel("fixture", "mock");
    assert.ok(model);
    const settingsManager = SettingsManager.inMemory({
      packages: [resolve(dirname(fileURLToPath(import.meta.url)), "..")],
      cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
    });
    const parentManager = SessionManager.create(root, root);
    const context = {
      cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
      modelRegistry: {
        getRegisteredProviderIds: () => ["fixture"],
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
      },
      isProjectTrusted: () => false,
      abort: () => {},
    } as unknown as ExtensionContext;
    const pi = {
      getSettings: () => settingsManager.getSettings(),
      appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
    } as unknown as ExtensionAPI;
    agents = new Subagents(pi, () => context);
    const childPersona = parsePersona("worker", "---\nmode: all\ntools: bash\n---\nCHILD");
    const result = await agents.delegate({ id: "a", persona: "worker", task: "run" }, [childPersona]);
    assert.equal(result.status, "done");
    assert.equal(requests.length, 2);
    assert.match(requests[0]!.timeout, /default 300/);
    assert.equal(requests[1]!.result, "Downloading 100%\n[2x] WARN\n");
    const child = agents.list()[0]!;
    const extensionPaths = child.session!.resourceLoader.getExtensions().extensions.map((extension) => extension.resolvedPath);
    assert.ok(extensionPaths.every((path) => !isOwnExtension(path)));
  } finally {
    await agents?.close();
    await restore();
  }
});
