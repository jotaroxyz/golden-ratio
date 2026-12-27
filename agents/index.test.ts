import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configPath, readSection } from "../config.ts";
import { PERSONA_STATE } from "../session.ts";
import { type PromptInputs } from "../prompt.ts";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import { modelReference } from "./model.ts";
import { parsePersona } from "./personas.ts";
import { pickPersona } from "./picker.ts";
import agents, { agentsConfigSchema, TOOL_BASELINE } from "./index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

function personaFile(prompt: string, tools?: string): string {
  return `---\nmode: agent${tools ? `\ntools: ${tools}` : ""}\n---\n${prompt}\n`;
}

test("main persona selection reconciles catalog edits, directory changes, and tool restoration", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  const branch = [{ type: "custom", customType: "golden-ratio:persona", data: { name: "writer", previousTools: ["read", "bash", "delegate"] } }];
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  const entries: { customType: string; data: unknown }[] = [];
  const notifications: string[] = [];
  let nextInput: string | undefined;
  let activeTools = ["read", "bash", "delegate"];
  let registeredTool: Tool | undefined;
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: (tool: Tool) => { registeredTool = tool; },
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: (message: string) => notifications.push(message),
      setStatus: () => {},
      select: async () => undefined,
      input: async () => nextInput,
    },
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  agents(pi);
  const settings: SettingsItem[] = [];
  events.emit(SETTINGS, settings);
  const start = events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
  const before = events.listeners("before_agent_start")[0] as (event: { systemPromptOptions: PromptInputs }, context: ExtensionContext) => void;
  const toolCall = events.listeners("tool_call")[0] as (event: { toolName: string; input: unknown }) => { block: boolean; reason: string } | undefined;
  const prompt = () => {
    const options = { sections: {}, selectedTools: [...activeTools] } as unknown as PromptInputs;
    before({ systemPromptOptions: options }, ctx);
    return options;
  };
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("first draft", "read"));
    await start({ reason: "startup" }, ctx);
    assert.deepEqual(activeTools, ["read"]);
    assert.match(prompt().sections["golden_ratio_persona"]!, /first draft/);

    await writeFile(join(root, "agents", "writer.md"), personaFile("second draft", "bash"));
    await commands.get("persona")!.handler("", ctx);
    assert.deepEqual(activeTools, ["bash"], "cancelling the picker still reconciles the loaded catalog");
    assert.match(prompt().sections["golden_ratio_persona"]!, /second draft/);
    assert.match(toolCall({ toolName: "read", input: {} })?.reason ?? "", /not allowed by this persona/);
    assert.equal(entries.filter((entry) => entry.customType === PERSONA_STATE).length, 0, "cancelling selection must not persist a new selection");

    await unlink(join(root, "agents", "writer.md"));
    await commands.get("persona")!.handler("", ctx);
    assert.deepEqual(activeTools, [], "an unavailable selected persona must fail closed");
    assert.throws(() => prompt(), /main persona is unavailable: writer/);
    assert.match(toolCall({ toolName: "read", input: {} })?.reason ?? "", /unavailable: writer/);
    await assert.rejects(
      registeredTool!.execute(
        "call",
        { tasks: [{ id: "child", persona: "worker", task: "task" }] },
        undefined,
        undefined,
        ctx as unknown as Parameters<Tool["execute"]>[4],
      ),
      /main persona is unavailable: writer/,
    );

    await writeFile(join(root, "agents", "writer.md"), personaFile("third draft"));
    await commands.get("persona")!.handler("", ctx);
    assert.deepEqual(activeTools, ["read", "bash", "delegate"], "a returning unrestricted persona restores the prior loadout");
    assert.match(prompt().sections["golden_ratio_persona"]!, /third draft/);
    assert.equal(toolCall({ toolName: "read", input: {} }), undefined);

    nextInput = join(root, "alternate");
    await mkdir(nextInput);
    await writeFile(join(nextInput, "writer.md"), personaFile("alternate draft", "read"));
    await settings.find((item) => item.id === "agents.directory")!.open(ctx);
    assert.match(prompt().sections["golden_ratio_persona"]!, /alternate draft/);
    assert.deepEqual(activeTools, ["read"]);
    await commands.get("persona")!.handler("none", ctx);
    assert.deepEqual(activeTools, ["read", "bash", "delegate"]);
    assert.equal(prompt().sections["golden_ratio_persona"], undefined);
    assert.deepEqual(entries.at(-1), { customType: "golden-ratio:persona", data: {} });
    assert.deepEqual(notifications, ["main persona is unavailable: writer"]);
  } finally {
    await restore();
  }
});

test("a persona that does not narrow tools never restores a stale loadout", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  const branch = [{ type: "custom", customType: "golden-ratio:persona", data: { name: "writer", previousTools: ["read"] } }];
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  let activeTools = ["read", "bash"];
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: () => {},
    appendEntry: () => {},
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root, mode: "rpc", hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, select: async () => undefined, input: async () => undefined },
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  agents(pi);
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("write prose"));
    await mkdir(join(root, "agents", "unused"));
    const start = events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
    await start({ reason: "startup" }, ctx);
    assert.deepEqual(activeTools, ["read", "bash"], "an unrestricted persona must not touch the host tool set");
    activeTools = ["read"];
    await commands.get("persona")!.handler("", ctx);
    assert.deepEqual(activeTools, ["read"], "reloading the catalog must not re-enable tools the user disabled");
  } finally {
    await restore();
  }
});


function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function makeHarness(root: string, branch: unknown[], initialTools = ["read", "bash", "delegate"]) {
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  const entries: { customType: string; data: unknown }[] = [];
  const notifications: string[] = [];
  const statuses = new Map<string, string>();
  let activeTools = [...initialTools];
  let registeredTool: Tool | undefined;
  let selector: ((labels: string[]) => string | undefined) | undefined;
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: (tool: Tool) => { registeredTool = tool; },
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: (message: string) => { notifications.push(message); },
      setStatus: (key: string, value: string) => { statuses.set(key, value); },
      select: async (_title: string, labels: string[]) => selector?.(labels),
      input: async () => undefined,
    },
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  agents(pi);
  const settings: SettingsItem[] = [];
  events.emit(SETTINGS, settings);
  const before = events.listeners("before_agent_start")[0] as (event: { systemPromptOptions: PromptInputs }, context: ExtensionContext) => void;
  const toolCall = events.listeners("tool_call")[0] as (event: { toolName: string; input: unknown }) => { block: boolean; reason: string } | undefined;
  return {
    ctx, commands, entries, notifications, statuses, settings,
    get active() { return [...activeTools]; },
    set active(tools: string[]) { activeTools = [...tools]; },
    get tool() { return registeredTool; },
    set select(fn: ((labels: string[]) => string | undefined) | undefined) { selector = fn; },
    start: () => (events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>)({ reason: "startup" }, ctx),
    tree: () => (events.listeners("session_tree")[0] as (event: unknown, context: ExtensionContext) => Promise<void>)({}, ctx),
    prompt: () => {
      const options = { sections: {}, selectedTools: [...activeTools] } as unknown as PromptInputs;
      before({ systemPromptOptions: options }, ctx);
      return options;
    },
    toolCall: (toolName: string, input: Record<string, unknown>) => toolCall({ toolName, input }),
  };
}

test("default restricted persona keeps one baseline across reload and session_tree", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    await mkdir(join(root, "golden-ratio"));
    await writeFile(configPath(), JSON.stringify({ agents: { default: "writer" } }));
    const h = makeHarness(root, []);
    await h.start();
    assert.deepEqual(h.active, ["read"]);
    await h.tree();
    assert.deepEqual(h.active, ["read"], "re-applying the same persona must not recapture the narrowed loadout");
    await h.commands.get("persona")!.handler("none", h.ctx);
    assert.deepEqual(h.active, ["read", "bash", "delegate"]);
  } finally {
    await restore();
  }
});

test("branch navigation restores the host baseline and ignores stale persisted tool snapshots", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    await writeFile(join(root, "agents", "free.md"), personaFile("FREE"));
    const branch: unknown[] = [{ type: "custom", customType: PERSONA_STATE, data: { name: "writer", previousTools: ["only-stale"] } }];
    const h = makeHarness(root, branch);
    await h.start();
    assert.deepEqual(h.active, ["read"]);
    branch.length = 0;
    await h.tree();
    assert.deepEqual(h.active, ["read", "bash", "delegate"], "leaving a persona branch must restore the session baseline");
    assert.equal(h.prompt().sections["golden_ratio_persona"], undefined);
    branch.push({ type: "custom", customType: PERSONA_STATE, data: { name: "free", previousTools: ["only-stale"] } });
    await h.tree();
    assert.deepEqual(h.active, ["read", "bash", "delegate"], "an unrestricted persona must not replay a persisted snapshot");
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /FREE/);
    branch.push({ type: "custom", customType: PERSONA_STATE, data: { name: "writer" } });
    await h.tree();
    assert.deepEqual(h.active, ["read"]);
    branch.push({ type: "custom", customType: PERSONA_STATE, data: { name: "free" } });
    await h.tree();
    assert.deepEqual(h.active, ["read", "bash", "delegate"]);
  } finally {
    await restore();
  }
});

test("branch switch without its own tool baseline does not reuse the previous branch baseline", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-branch-no-baseline-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    const branch: unknown[] = [
      { type: "custom", customType: PERSONA_STATE, data: { name: "writer" } },
      { type: "custom", customType: TOOL_BASELINE, data: { tools: ["read", "bash", "delegate"] } },
    ];
    const h = makeHarness(root, branch);
    await h.start();
    assert.deepEqual(h.active, ["read"]);
    branch.length = 0;
    h.active = ["read", "bash"];
    await h.tree();
    assert.deepEqual(h.active, ["read", "bash"], "a branch without a baseline must not replay the stale baseline");
    const baseline = h.entries.findLast((entry) => entry.customType === TOOL_BASELINE);
    assert.deepEqual(baseline?.data, { tools: ["read", "bash"] });
  } finally {
    await restore();
  }
});

test("failed config or catalog discovery still restores branch state fail-closed with sanitized display text", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    await writeFile(join(root, "agents"), "not a directory");
    await mkdir(join(root, "golden-ratio"));
    await writeFile(configPath(), "{not json");
    const payload = "writer \x1b]52;c;ZXZpbA==\x07";
    const branch = [{ type: "custom", customType: PERSONA_STATE, data: { name: payload } }];
    const h = makeHarness(root, branch);
    await h.start();
    assert.deepEqual(h.active, []);
    assert.throws(() => h.prompt(), /main persona is unavailable/);
    assert.match(h.toolCall("read", {})?.reason ?? "", /unavailable/);
    assert.ok(h.notifications.some((message) => message.includes("main persona is unavailable")));
    for (const message of h.notifications) assert.ok(!hasControl(message), JSON.stringify(message));
    const status = h.statuses.get(PERSONA_STATE) ?? "";
    assert.ok(!hasControl(status), JSON.stringify(status));
  } finally {
    await restore();
  }
});

test("session_tree rediscovers the persona catalog before restoring branch state", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("OLD_PROMPT", "read bash"));
    const branch = [{ type: "custom", customType: PERSONA_STATE, data: { name: "writer" } }];
    const h = makeHarness(root, branch);
    await h.start();
    assert.deepEqual(h.active, ["read", "bash"]);
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /OLD_PROMPT/);
    await writeFile(join(root, "agents", "writer.md"), personaFile("NEW_PROMPT_TIGHTENED", "read"));
    await h.tree();
    assert.deepEqual(h.active, ["read"]);
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /NEW_PROMPT_TIGHTENED/);
    await writeFile(join(root, "agents", "fresh.md"), personaFile("FRESH_PERSONA"));
    branch.push({ type: "custom", customType: PERSONA_STATE, data: { name: "fresh" } });
    await h.tree();
    assert.ok(!h.notifications.some((message) => message.includes("unavailable")));
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /FRESH_PERSONA/);
  } finally {
    await restore();
  }
});

test("the production persona path recovers after a permission fix", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    await mkdir(join(root, "agents"));
    const file = join(root, "agents", "writer.md");
    await writeFile(file, personaFile("WRITER"));
    await chmod(file, 0o000);
    const h = makeHarness(root, []);
    await h.start();
    assert.ok(h.notifications.some((message) => message.includes("EACCES")));
    await chmod(file, 0o644);
    const count = h.notifications.length;
    await h.commands.get("persona")!.handler("", h.ctx);
    assert.equal(h.notifications.length, count, "a recovered file must not replay the cached error");
    await h.commands.get("persona")!.handler("writer", h.ctx);
    assert.equal(h.notifications.length, count);
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /WRITER/);
  } finally {
    await restore();
  }
});

test("persona picker maps selections by identity even when display labels collide", async () => {
  const none = parsePersona("(none)", "");
  const alice = { ...parsePersona("alice", "---\ndescription: fast\n---\n"), description: "fast" };
  const aliceDash = parsePersona("alice — fast", "");
  let labels: string[] = [];
  let choose = 1;
  const ctx = {
    mode: "rpc",
    ui: { select: async (_title: string, offered: string[]) => { labels = offered; return offered[choose]; } },
  } as unknown as ExtensionCommandContext;
  assert.equal(await pickPersona(ctx, [none]), "(none)");
  choose = 0;
  assert.equal(await pickPersona(ctx, [none]), "");
  choose = 2;
  assert.equal(await pickPersona(ctx, [alice, aliceDash]), "alice — fast");
  assert.equal(new Set(labels).size, labels.length);
});

test("agents config accepts the legacy default alias and settings keep session and default persona actions distinct", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    assert.deepEqual(agentsConfigSchema.parse({ default: "writer" }), { directory: undefined, persona: "writer" });
    assert.deepEqual(agentsConfigSchema.parse({ persona: "a", default: "b" }), { directory: undefined, persona: "a" });
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    const h = makeHarness(root, []);
    h.select = (offered) => offered.find((label) => label.startsWith("writer"));
    const personaSetting = h.settings.find((item) => item.id === "agents.persona");
    const defaultSetting = h.settings.find((item) => item.id === "agents.default");
    assert.ok(personaSetting);
    assert.ok(defaultSetting);
    await personaSetting.open(h.ctx);
    assert.deepEqual(h.active, ["read"]);
    assert.equal((await readSection("agents")).persona, undefined, "the session persona setting must not write config");
    await defaultSetting.open(h.ctx);
    assert.equal((await readSection("agents")).persona, "writer", "the default persona setting writes agents.persona");
  } finally {
    await restore();
  }
});

test("delegate renderers strip terminal controls from ids, personas, and output", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-");
  try {
    const h = makeHarness(root, []);
    const theme = { fg: (_color: string, text: string) => text };
    const rendered = h.tool as unknown as {
      renderCall(args: unknown, theme: unknown, context: unknown): unknown;
      renderResult(result: unknown, options: unknown, theme: unknown, context: unknown): unknown;
    };
    const text = (component: unknown) => (component as { render(width: number): readonly string[] }).render(80).join("\n");
    assert.ok(!hasControl(text(rendered.renderCall({ tasks: [{ id: "a\x1b]52;c;ZXZpbA==\x07" }] }, theme, {}))));
    const details = { results: [{ id: "c\x1b[2J", persona: "p\x1b]52;c;ZXZpbA==\x07", status: "error", output: "", sessionFile: "" }] };
    const result = { content: [{ type: "text", text: "out \x1b]52;c;ZXZpbA==\x07 tail" }], details };
    assert.ok(!hasControl(text(rendered.renderResult(result, { expanded: false }, theme, {}))));
    assert.ok(!hasControl(text(rendered.renderResult(result, { expanded: true }, theme, {}))));
  } finally {
    await restore();
  }
});

type ModelFixture = { provider: string; id: string };

function makeModelHarness(
  root: string,
  branch: unknown[],
  options: {
    model?: ModelFixture;
    thinking?: ThinkingLevel;
    authenticated?: (model: ModelFixture) => boolean;
    mirrorBranch?: boolean;
  } = {},
) {
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  const entries: { customType: string; data: unknown }[] = [];
  const notifications: string[] = [];
  const statuses = new Map<string, string>();
  let activeTools = ["read", "bash", "delegate"];
  let registeredTool: Tool | undefined;
  let currentModel: ModelFixture = options.model ?? { provider: "fixture", id: "base" };
  let thinking: ThinkingLevel = options.thinking ?? "off";
  const models: ModelFixture[] = [
    { provider: "fixture", id: "base" },
    { provider: "fixture", id: "alpha" },
    { provider: "fixture", id: "beta" },
    { provider: "fixture", id: "locked" },
  ];
  const setModelCalls: string[] = [];
  const setThinkingCalls: ThinkingLevel[] = [];
  let getThinkingCalls = 0;
  const allowed = (model: ModelFixture) => options.authenticated?.(model) ?? true;
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: (tool: Tool) => { registeredTool = tool; },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ customType, data });
      if (options.mirrorBranch) branch.push({ type: "custom", customType, data });
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
    setModel: async (model: ModelFixture) => {
      setModelCalls.push(modelReference(model));
      if (!allowed(model)) return false;
      currentModel = model;
      return true;
    },
    getThinkingLevel: () => {
      getThinkingCalls++;
      return thinking;
    },
    setThinkingLevel: (level: ThinkingLevel) => {
      setThinkingCalls.push(level);
      thinking = level;
    },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    mode: "rpc",
    hasUI: true,
    get model() { return currentModel; },
    modelRegistry: {
      getAll: () => models,
      hasConfiguredAuth: (model: ModelFixture) => allowed(model),
    },
    ui: {
      notify: (message: string) => { notifications.push(message); },
      setStatus: (key: string, value: string) => { statuses.set(key, value); },
      select: async () => undefined,
      input: async () => undefined,
    },
    sessionManager: { getBranch: () => branch },
    isProjectTrusted: () => false,
  } as unknown as ExtensionContext & ExtensionCommandContext;
  agents(pi);
  const before = events.listeners("before_agent_start")[0] as (event: { systemPromptOptions: PromptInputs }, context: ExtensionContext) => void;
  const toolCall = events.listeners("tool_call")[0] as (event: { toolName: string; input: unknown }) => { block: boolean; reason: string } | undefined;
  return {
    ctx, commands, entries, notifications, statuses,
    get active() { return [...activeTools]; },
    get model() { return currentModel; },
    get thinking() { return thinking; },
    get setModelCalls() { return [...setModelCalls]; },
    get setThinkingCalls() { return [...setThinkingCalls]; },
    get getThinkingCalls() { return getThinkingCalls; },
    get tool() { return registeredTool; },
    start: () => (events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>)({ reason: "startup" }, ctx),
    tree: () => (events.listeners("session_tree")[0] as (event: unknown, context: ExtensionContext) => Promise<void>)({}, ctx),
    prompt: () => {
      const options = { sections: {}, selectedTools: [...activeTools] } as unknown as PromptInputs;
      before({ systemPromptOptions: options }, ctx);
      return options;
    },
    toolCall: (toolName: string, input: Record<string, unknown>) => toolCall({ toolName, input }),
  };
}

function personaWithOverrides(prompt: string, model?: string, thinking?: string): string {
  return `---\nmode: agent\ntools: read${model ? `\nmodel: ${model}` : ""}${thinking ? `\nthinking: ${thinking}` : ""}\n---\n${prompt}\n`;
}

test("main persona model and thinking overrides apply, restore, persist, and reload", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-model-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaWithOverrides("WRITER", "fixture/alpha", "high"));
    await writeFile(join(root, "agents", "free.md"), "---\nmode: agent\nmodel: fixture/beta\nthinking: low\n---\nFREE\n");
    await writeFile(join(root, "agents", "plain.md"), personaFile("PLAIN"));
    const branch: unknown[] = [];
    const h = makeModelHarness(root, branch, { mirrorBranch: true });
    await h.start();
    assert.equal(h.model.id, "base");
    assert.equal(h.thinking, "off");
    assert.equal(h.getThinkingCalls, 0, "a persona without overrides must not touch model APIs");
    assert.deepEqual(h.setModelCalls, []);

    await h.commands.get("persona")!.handler("writer", h.ctx);
    assert.equal(h.model.id, "alpha");
    assert.equal(h.thinking, "high");
    assert.deepEqual(h.active, ["read"]);
    assert.deepEqual(h.entries.at(-1), {
      customType: PERSONA_STATE,
      data: { name: "writer", previousModel: "fixture/base", previousThinking: "off" },
    });

    await h.commands.get("persona")!.handler("plain", h.ctx);
    assert.equal(h.model.id, "base");
    assert.equal(h.thinking, "off");
    assert.deepEqual(h.active, ["read", "bash", "delegate"]);

    await h.commands.get("persona")!.handler("free", h.ctx);
    assert.equal(h.model.id, "beta");
    assert.equal(h.thinking, "low");
    assert.deepEqual(h.entries.at(-1)?.data, { name: "free", previousModel: "fixture/base", previousThinking: "off" });

    const persisted = [...branch];
    const reloaded = makeModelHarness(root, persisted);
    await reloaded.start();
    assert.equal(reloaded.model.id, "beta");
    assert.equal(reloaded.thinking, "low");
    assert.deepEqual(reloaded.active, ["read", "bash", "delegate"]);

    persisted.push({ type: "custom", customType: PERSONA_STATE, data: {} });
    await reloaded.tree();
    assert.equal(reloaded.model.id, "base");
    assert.equal(reloaded.thinking, "off");
    assert.deepEqual(reloaded.active, ["read", "bash", "delegate"]);

    await reloaded.commands.get("persona")!.handler("writer", reloaded.ctx);
    assert.equal(reloaded.model.id, "alpha");
    assert.equal(reloaded.thinking, "high");
    await reloaded.commands.get("persona")!.handler("none", reloaded.ctx);
    assert.equal(reloaded.model.id, "base");
    assert.equal(reloaded.thinking, "off");
    assert.deepEqual(reloaded.active, ["read", "bash", "delegate"]);
    assert.deepEqual(reloaded.entries.at(-1), { customType: PERSONA_STATE, data: {} });
  } finally {
    await restore();
  }
});

test("invalid or unauthenticated persona models fail closed on restore and recover", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-agents-model-fail-");
  try {
    await mkdir(join(root, "agents"));
    const writer = join(root, "agents", "writer.md");
    await writeFile(writer, personaWithOverrides("WRITER", "fixture/missing", "high"));
    const branch: unknown[] = [{
      type: "custom", customType: PERSONA_STATE,
      data: { name: "writer", previousModel: "fixture/base", previousThinking: "off" },
    }];
    const h = makeModelHarness(root, branch);
    await h.start();
    assert.deepEqual(h.active, []);
    assert.equal(h.model.id, "base");
    assert.ok(h.notifications.some((message) => message.includes("unknown model: fixture/missing")));
    assert.ok(h.notifications.every((message) => !hasControl(message)));
    assert.throws(() => h.prompt(), /main persona is unavailable: writer/);
    assert.match(h.toolCall("read", {})?.reason ?? "", /unavailable: writer/);

    await writeFile(writer, personaWithOverrides("WRITER", "fixture/alpha", "high"));
    await h.commands.get("persona")!.handler("", h.ctx);
    assert.equal(h.model.id, "alpha");
    assert.equal(h.thinking, "high");
    assert.deepEqual(h.active, ["read"]);
    assert.match(h.prompt().sections["golden_ratio_persona"]!, /WRITER/);

    await writeFile(join(root, "agents", "locked.md"), personaWithOverrides("LOCKED", "fixture/locked"));
    const lockedBranch: unknown[] = [{
      type: "custom", customType: PERSONA_STATE,
      data: { name: "locked", previousModel: "fixture/base", previousThinking: "off" },
    }];
    const locked = makeModelHarness(root, lockedBranch, { authenticated: (model) => model.id !== "locked" });
    await locked.start();
    assert.deepEqual(locked.active, []);
    assert.equal(locked.model.id, "base");
    assert.ok(locked.notifications.some((message) => message.includes("model authentication unavailable: fixture/locked")));
    assert.throws(() => locked.prompt(), /main persona is unavailable: locked/);
  } finally {
    await restore();
  }
});
