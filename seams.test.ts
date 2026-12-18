import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  CustomEditor,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  ToolExecutionComponent,
  UserMessageComponent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ProviderConfig,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, TuiAltScreen, TuiMainScreen, type TUI } from "@earendil-works/pi-tui";
import agentsExtension from "./agents/index.ts";
import { loadPersonas, parsePersona } from "./agents/personas.ts";
import { blockedToolReason, personaPromptSection, personaToolSelection, PERSONA_SECTION, SUBAGENT_NOTE, SUBAGENTS_SECTION } from "./agents/policy.ts";
import { Subagents } from "./agents/subagents.ts";
import { configPath, readConfig, readSection, updateConfig, updateSection } from "./config.ts";
import {
  DEFAULT_CONFIG as DEFAULT_FLEX_CONFIG,
  loadConfigSnapshot as loadFlexSnapshot,
  sanitizeConfig as sanitizeFlexConfig,
  saveConfig as saveFlexConfig,
} from "./flex/config.ts";
import "./piutify/config.ts";
import { installConversationColumn } from "./piutify/conversation.ts";
import { installCompactDock } from "./piutify/dock.ts";
import { sidebarCost } from "./piutify/sidebar.ts";
import { installThinkingPanels } from "./piutify/thinking.ts";
import { installCollapsedToolImages } from "./piutify/tools.ts";
import { installUserPrompts } from "./piutify/user.ts";
import { assemblePromptInputs, usePromptPipeline, type PromptInputs } from "./prompt.ts";
import "./qol/index.ts";
import { installHistory } from "./qol/history.ts";
import {
  CHILD_STATE,
  METRICS_ENTRY,
  PERSONA_STATE,
  WAKE,
  childIndexOf,
  entryUsage,
  isChildState,
  isPersonaState,
  isSessionMetrics,
  lastCustomEntryData,
  sessionMetrics,
  transcriptTotals,
  type ChildState,
} from "./session.ts";
import {
  ConfigError,
  loadConfig as loadPromptConfig,
  loadRevision as loadPromptRevision,
  saveConfig as savePromptConfig,
} from "./system-prompt/config.ts";
import systemPromptExtension from "./system-prompt/index.ts";
import type { PromptConfig } from "./system-prompt/model.ts";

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

test("session cost readers agree across message, usage, compaction, and branch-summary entries", () => {
  const usage = (cost: number) => ({
    input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0, totalTokens: 18,
    cost: { total: cost },
  });
  const entries = [
    { type: "message", message: { role: "assistant", provider: "fixture", model: "model-a", usage: usage(1.5), timestamp: 1000 } },
    { type: "message", message: { role: "toolResult", usage: usage(0.25), timestamp: 1000 } },
    { type: "usage", kind: "subagent:child-a", usage: usage(99) },
    { type: "usage", usage: usage(0.5) },
    { type: "compaction", summary: "saved", tokensBefore: 100, usage: usage(0.75) },
    { type: "branch_summary", summary: "branch", usage: usage(0.25) },
    { type: "custom", customType: "fixture", data: {}, usage: usage(50) },
    { type: "message", message: { role: "user", usage: usage(7), timestamp: 1000 } },
    { type: "usage", usage: { input: -1, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cost: { total: Number.POSITIVE_INFINITY } } },
  ] as unknown as SessionEntry[];
  const totals = transcriptTotals(entries);
  assert.deepEqual(totals, {
    input: 50, output: 25, cacheRead: 10, cacheWrite: 5, reasoning: 0, total: 90, cost: 3.25, messages: 1,
  });
  assert.equal(sidebarCost(entries), totals.cost);
  assert.equal(entryUsage(entries[0])?.model, "fixture/model-a");
  assert.equal(entryUsage(entries[2]), undefined, "legacy delegated usage must not be counted twice");
});

test("custom session entries round-trip and validate through main and child readers", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-session-"));
  try {
    const childPersona = parsePersona("worker", "---\nmode: all\ntools: read bash\n---\nCHILD_PERSONA");
    const sessionFile = join(root, "child-a.jsonl");
    const manager = SessionManager.create(root, root);
    manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    const metrics = { elapsed: 1500.5, turns: 4 };
    manager.appendCustomEntry(METRICS_ENTRY, metrics);
    manager.appendCustomEntry(PERSONA_STATE, { name: "writer", previousTools: ["read", "bash"] });
    manager.appendCustomEntry(CHILD_STATE, { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    const file = manager.getSessionFile();
    assert.ok(file);
    const reopened = SessionManager.open(file, root);
    const branch = reopened.getBranch();

    const metricsData = lastCustomEntryData(branch, METRICS_ENTRY);
    assert.equal(isSessionMetrics(metricsData), true);
    assert.deepEqual(metricsData, metrics);
    assert.deepEqual(sessionMetrics(branch), metrics);
    for (const value of [null, [], "metrics", { elapsed: -1, turns: 2 }, { elapsed: 5, turns: 1.5 }, { elapsed: "5", turns: 2 }]) {
      assert.equal(isSessionMetrics(value), false);
    }
    reopened.appendCustomEntry(METRICS_ENTRY, { elapsed: -1, turns: 99 });
    assert.deepEqual(sessionMetrics(reopened.getBranch()), metrics, "malformed checkpoints fall back to the last valid checkpoint");

    const personaData = lastCustomEntryData(branch, PERSONA_STATE);
    assert.equal(isPersonaState(personaData), true);
    assert.deepEqual(personaData, { name: "writer", previousTools: ["read", "bash"] });
    for (const value of [null, [], "writer", { name: 42 }, { name: "writer", previousTools: "read" }, { name: "writer", previousTools: [1] }]) {
      assert.equal(isPersonaState(value), false);
    }
    assert.equal(isPersonaState({}), true);
    reopened.appendCustomEntry(PERSONA_STATE, { name: 42 });
    assert.equal(isPersonaState(lastCustomEntryData(reopened.getBranch(), PERSONA_STATE)), false, "the main reader rejects a malformed persona state");

    const childEntry = lastCustomEntryData(branch, CHILD_STATE);
    assert.deepEqual(childIndexOf(childEntry), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    assert.equal(isChildState(childEntry), false, "parent branches persist only the child index");

    const childFull: ChildState = {
      id: "a", parentId: "parent", persona: childPersona, sessionFile, status: "done",
      elapsedMs: 25, startedAt: 1000, finishedAt: 1025, lastToolAt: 1010,
    };
    const childManager = SessionManager.create(root, join(root, "subagents"));
    childManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    childManager.appendCustomEntry(CHILD_STATE, childFull);
    const childFile = childManager.getSessionFile();
    assert.ok(childFile);
    const storedChild = lastCustomEntryData(SessionManager.open(childFile, join(root, "subagents")).getBranch(), CHILD_STATE);
    assert.equal(isChildState(storedChild), true);
    assert.deepEqual(storedChild, childFull);
    assert.deepEqual(childIndexOf(storedChild), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    for (const value of [
      null, "child", {},
      { id: 1, parentId: "parent", persona: childPersona, sessionFile, status: "done" },
      { id: "a", parentId: 2, persona: childPersona, sessionFile, status: "done" },
      { id: "a", parentId: "parent", persona: {}, sessionFile, status: "done" },
      { id: "a", parentId: "parent", persona: childPersona, status: "done" },
    ]) {
      assert.equal(isChildState(value), false);
      assert.equal(childIndexOf(value), undefined);
    }
    const missingStatus = { id: "a", parentId: "parent", persona: childPersona, sessionFile };
    assert.equal(isChildState(missingStatus), false);
    assert.deepEqual(childIndexOf(missingStatus), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    assert.equal(isChildState({ ...childFull, status: "unknown" }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("config sections round-trip typed updates, sanitize invalid data, and keep flex snapshots aligned", async () => {
  await isolated("golden-ratio-seams-config-", async () => {
    assert.deepEqual(await readSection("agents"), { directory: undefined, persona: undefined });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true,
    });
    assert.deepEqual(await readSection("qol"), { history: true, shellEdits: true, bashqol: true, repeatGuard: false });
    assert.deepEqual(await readSection("flex"), DEFAULT_FLEX_CONFIG);
    assert.deepEqual(await readSection("system-prompt"), {
      config: {
        version: 2, enabled: false, active: "custom",
        profiles: [{
          id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
          includeNew: true, interpolate: false, variables: {}, disabledTools: [],
        }],
      },
      history: [],
    });

    const prompt = promptConfig(["write"]);
    const document = await loadPromptConfig();
    const saved = await savePromptConfig({ config: prompt, revision: document.revision });
    assert.deepEqual(saved.config, prompt);
    assert.deepEqual((await loadPromptConfig()).config, prompt);
    const nextPrompt = promptConfig([]);
    const savedNext = await savePromptConfig({ config: nextPrompt, revision: saved.revision });
    assert.equal(savedNext.history[0]?.name, "Custom");
    assert.deepEqual(await loadPromptRevision(savedNext.history[0].id), { config: prompt });
    assert.deepEqual((await loadPromptConfig()).config, nextPrompt);

    await updateSection("agents", { persona: "writer" });
    await updateSection("agents", { directory: "agents-dir" });
    assert.deepEqual(await readSection("agents"), { directory: "agents-dir", persona: "writer" });
    await updateSection("piutify", { sidebar: true, conversationWidth: 120 });
    await updateSection("piutify", { minimalPrompt: false });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: true, centerConversation: false, conversationWidth: 120, minimalPrompt: false, toolPreviews: true,
    });
    await updateSection("qol", { history: false });
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: true, bashqol: true, repeatGuard: false });

    const flexNext = sanitizeFlexConfig({
      source: "longest",
      presence: {
        ...DEFAULT_FLEX_CONFIG.presence,
        clientId: " 1234567890123 ",
        updateIntervalSec: 9999,
        buttons: [{ label: " Docs ", url: " https://example.com/a " }, { label: "", url: "ftp://bad" }],
      },
      widget: { ...DEFAULT_FLEX_CONFIG.widget, enabled: true, port: 5000, key: " key with spaces " },
      usage: { extraSessionDirs: [" /tmp/extra ", "   "] },
    });
    const updatedFlex = await updateSection("flex", () => flexNext);
    assert.deepEqual(updatedFlex, flexNext);
    assert.deepEqual(await readSection("flex"), flexNext);
    assert.equal(flexNext.presence.updateIntervalSec, 3600);
    assert.deepEqual(flexNext.presence.buttons, [{ label: "Docs", url: "https://example.com/a" }]);
    assert.equal(flexNext.widget.key, "keywithspaces");
    assert.deepEqual(flexNext.usage.extraSessionDirs, ["/tmp/extra"]);

    const currentPrompt = await readSection("system-prompt");
    const updatedPrompt = await updateSection("system-prompt", (current) => ({ config: nextPrompt, history: current.history }));
    assert.deepEqual(updatedPrompt, { config: nextPrompt, history: currentPrompt.history });
    assert.deepEqual(await readSection("system-prompt"), updatedPrompt);

    await updateConfig("unrelated", { keep: true, nested: { value: 1 } });
    await Promise.all([
      updateSection("agents", { persona: "concurrent-writer" }),
      updateSection("piutify", { toolPreviews: false }),
      updateSection("qol", { shellEdits: false }),
      updateSection("flex", { source: "latest" }),
      updateSection("system-prompt", (current) => ({ config: { ...current.config, enabled: true }, history: current.history })),
    ]);
    assert.deepEqual((await readConfig()).unrelated, { keep: true, nested: { value: 1 } });
    assert.deepEqual(await readSection("agents"), { directory: "agents-dir", persona: "concurrent-writer" });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: true, centerConversation: false, conversationWidth: 120, minimalPrompt: false, toolPreviews: false,
    });
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: false, bashqol: true, repeatGuard: false });
    assert.equal((await readSection("system-prompt")).config.enabled, true);

    const snapshot = loadFlexSnapshot();
    const parsedFlex = await readSection("flex");
    const rawConfig = await readConfig();
    assert.deepEqual(snapshot.config, parsedFlex);
    assert.equal(parsedFlex.source, "latest");
    assert.deepEqual(snapshot.config, sanitizeFlexConfig(rawConfig.flex));
    assert.equal(snapshot.stamp, createHash("sha256").update(await readFile(configPath(), "utf8")).digest("hex"));

    const savedFlex = sanitizeFlexConfig({ ...snapshot.config, widget: { ...snapshot.config.widget, port: 6000 } });
    await saveFlexConfig(savedFlex);
    assert.deepEqual(loadFlexSnapshot().config, savedFlex);
    assert.deepEqual(await readSection("flex"), savedFlex);
    assert.deepEqual((await readConfig()).unrelated, { keep: true, nested: { value: 1 } });

    await updateConfig("piutify", () => ({ sidebar: "yes", conversationWidth: -4 }));
    assert.deepEqual(await readSection("piutify"), {
      sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true,
    });
    await updateConfig("flex", () => ({
      source: "bogus",
      presence: { updateIntervalSec: "nope", buttons: [{ label: "ok", url: "not-a-url" }] },
      widget: { port: "bad" },
      usage: { extraSessionDirs: [1, "  ", " /kept "] },
    }));
    assert.deepEqual(await readSection("flex"), {
      source: "latest",
      presence: DEFAULT_FLEX_CONFIG.presence,
      widget: DEFAULT_FLEX_CONFIG.widget,
      usage: { extraSessionDirs: ["/kept"] },
    });
    await updateConfig("agents", () => ({ persona: 42 }));
    await assert.rejects(readSection("agents"), /agents\.persona must be a string/);
    await updateSection("agents", { persona: "fixed" });
    assert.deepEqual(await readSection("agents"), { directory: undefined, persona: "fixed" });
    await updateConfig("system-prompt", () => ({ version: 3 }));
    await assert.rejects(readSection("system-prompt"), (error: unknown) => error instanceof ConfigError && error.status === 400);
    await updateConfig("system-prompt", () => ({ ...nextPrompt, history: [] }));
    assert.deepEqual(await readSection("system-prompt"), { config: nextPrompt, history: [] });
  });
});

test("multi-patch install and restore cycles leave prototypes and instances pristine", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-patch-"));
  const theme = {} as unknown as Theme;
  const targets = [
    { name: "assistant.updateContent", object: AssistantMessageComponent.prototype, key: "updateContent" },
    { name: "tool.updateDisplay", object: ToolExecutionComponent.prototype, key: "updateDisplay" },
    { name: "user.rebuild", object: UserMessageComponent.prototype, key: "rebuild" },
    { name: "editor.addToHistory", object: CustomEditor.prototype, key: "addToHistory" },
    { name: "editor.handleInput", object: CustomEditor.prototype, key: "handleInput" },
    { name: "dock.mount", object: TuiAltScreen.prototype, key: "setLayoutRoot" },
    { name: "dock.render", object: TuiMainScreen.prototype, key: "render" },
  ] as const;
  const originals = targets.map((target) => Object.getOwnPropertyDescriptor(target.object, target.key));
  try {
    const cycle = (installReverse: boolean, restoreReverse: boolean, label: string) => {
      const editor = new Container();
      const sidebar = new Container();
      const children = Array.from({ length: 7 }, () => new Container());
      const tui = {
        mode: "regular",
        children,
        terminal: { columns: 120, rows: 24 },
        requestRender: () => {},
      } as unknown as TUI;
      const instanceTargets = [
        { object: editor, key: "render" },
        { object: editor, key: "handleMouse" },
        { object: children[3]!, key: "render" },
        { object: children[3]!, key: "handleMouse" },
      ] as const;
      const instanceOriginals = instanceTargets.map((target) => Object.getOwnPropertyDescriptor(target.object, target.key));
      const installs: (() => () => void)[] = [
        () => installCollapsedToolImages(() => true),
        () => installThinkingPanels(() => theme),
        () => installUserPrompts(() => theme, () => []),
        () => installHistory(join(root, `history-${label}.jsonl`), () => {}),
        () => installConversationColumn(editor, () => 40),
        () => installCompactDock(tui, { component: sidebar, enabled: () => true }),
      ];
      const ordered = installReverse ? [...installs].reverse() : installs;
      const disposers: (() => void)[] = [];
      try {
        for (const install of ordered) disposers.push(install());
        targets.forEach((target, index) => {
          const current = Object.getOwnPropertyDescriptor(target.object, target.key);
          assert.notEqual(current?.value, originals[index]?.value, `${target.name} installed during ${label}`);
        });
        instanceTargets.forEach((target, index) => {
          assert.notEqual(Object.getOwnPropertyDescriptor(target.object, target.key), instanceOriginals[index], `instance method installed during ${label}`);
        });
      } finally {
        if (restoreReverse) disposers.reverse();
        for (const dispose of disposers) dispose();
      }
      targets.forEach((target, index) => {
        assert.deepEqual(Object.getOwnPropertyDescriptor(target.object, target.key), originals[index], `${target.name} restored in ${label}`);
      });
      instanceTargets.forEach((target, index) => {
        assert.deepEqual(Object.getOwnPropertyDescriptor(target.object, target.key), instanceOriginals[index], `instance method restored in ${label}`);
      });
    };
    cycle(false, false, "forward-forward");
    cycle(false, true, "forward-reverse");
    cycle(true, false, "reverse-forward");
    cycle(true, true, "reverse-reverse");
    cycle(false, true, "repeat-one");
    cycle(true, true, "repeat-two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
  assert.equal(childOptions.sections[PERSONA_SECTION], personaPromptSection(child, SUBAGENT_NOTE));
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
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-child-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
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
    const expectedSection = personaPromptSection(childPersona, SUBAGENT_NOTE);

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
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});
