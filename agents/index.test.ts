import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type PromptInputs } from "../prompt.ts";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import agents from "./index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

function personaFile(prompt: string, tools?: string): string {
  return `---\nmode: agent${tools ? `\ntools: ${tools}` : ""}\n---\n${prompt}\n`;
}

test("main persona selection reconciles catalog edits, directory changes, and tool restoration", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-agents-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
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
    assert.equal(entries.length, 0, "cancelling selection must not persist a new selection");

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
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("a persona that does not narrow tools never restores a stale loadout", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-agents-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const branch = [{ type: "custom", customType: "golden-ratio:persona", data: { name: "writer" } }];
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
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});
