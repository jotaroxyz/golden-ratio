import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import agentsExtension from "../agents/index.ts";
import { loadPersonas, parsePersona } from "../agents/personas.ts";
import { PERSONA_SECTION, SUBAGENTS_SECTION, personaPromptSection } from "../agents/policy.ts";
import { updateSection } from "../config.ts";
import { usePromptPipeline, type PromptInputs } from "../prompt.ts";
import systemPromptExtension from "../system-prompt/index.ts";
import type { PromptConfig } from "../system-prompt/model.ts";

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

async function isolated(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    await run(root);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function promptConfig(disabledTools: string[]): PromptConfig {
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

test("persona and system-prompt profile composition matches across subsystem init order and keeps one active-tool owner", async () => {
  await isolated("golden-ratio-seams-prompt-", async (root) => {
    const agentsDir = join(root, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(agentsDir, "writer.md"), "---\nmode: agent\ntools: read bash write delegate\n---\nWRITER_PERSONA\n");
    await writeFile(join(agentsDir, "child.md"), "---\nmode: subagent\ndescription: CHILD_DESC\n---\nCHILD_PERSONA\n");
    const config = promptConfig(["write"]);
    await updateSection("system-prompt", () => ({ config, history: [] }));
    const { personas } = await loadPersonas(agentsDir);
    const writer = personas.find((persona) => persona.name === "writer");
    assert.ok(writer);
    const summaries: Record<string, unknown> = {};
    for (const order of ["agents-first", "system-prompt-first"] as const) {
      const host = promptHost(root, ["read", "bash", "write", "delegate", "edit"]);
      if (order === "agents-first") {
        agentsExtension(host.pi);
        systemPromptExtension(host.pi);
      } else {
        systemPromptExtension(host.pi);
        agentsExtension(host.pi);
      }
      const personaCommand = host.commands.get("persona");
      assert.ok(personaCommand);
      await personaCommand.handler("writer", host.context);
      const options = { cwd: root, sections: {}, selectedTools: ["read", "bash", "write", "delegate"] } as unknown as PromptInputs;
      await beforeAgentStart(host.events, options, host.context);
      assert.deepEqual(host.notifications, []);
      assert.equal(options.sections[PERSONA_SECTION], personaPromptSection(writer));
      assert.equal(options.sections[SUBAGENTS_SECTION], "child: CHILD_DESC");
      assert.deepEqual(options.selectedTools, ["read", "bash", "delegate"]);
      assert.deepEqual(host.pushed, [["read", "bash", "write", "delegate"]]);
      assert.deepEqual(host.active(), ["read", "bash", "write", "delegate"]);
      summaries[order] = {
        sections: { ...options.sections },
        selectedTools: [...options.selectedTools],
        active: host.active(),
        pushed: host.pushed,
        entries: host.entries,
        notifications: host.notifications,
      };
    }
    assert.deepEqual(summaries["agents-first"], summaries["system-prompt-first"]);
  });
});

test("prompt assembly pushes the persona-owned active loadout and leaves host tools alone when the profile narrows it", async () => {
  const host = promptHost("/unused", ["read", "write"]);
  const writer = parsePersona("writer", "---\ntools: read bash\n---\nWRITER_PERSONA");
  usePromptPipeline(host.pi).setPersona(() => ({ persona: writer }));
  const options = { cwd: "/unused", sections: {}, selectedTools: ["read", "write"] } as unknown as PromptInputs;
  await beforeAgentStart(host.events, options, host.context);
  assert.equal(options.sections[PERSONA_SECTION], personaPromptSection(writer));
  assert.deepEqual(options.selectedTools, ["read", "bash"]);
  assert.deepEqual(host.pushed, [["read", "bash"]]);
  assert.deepEqual(host.active(), ["read", "bash"]);

  usePromptPipeline(host.pi).setProfile({ load: async () => ({ disabledTools: ["bash"] }) });
  const narrowed = { cwd: "/unused", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
  await beforeAgentStart(host.events, narrowed, host.context);
  assert.equal(narrowed.sections[PERSONA_SECTION], personaPromptSection(writer));
  assert.deepEqual(narrowed.selectedTools, ["read"]);
  assert.deepEqual(host.pushed, [["read", "bash"]], "the profile filter must not rewrite the persona-owned active loadout");
  assert.deepEqual(host.active(), ["read", "bash"]);
});
