import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isolateAgentDirSync } from "../tests/isolate.ts";
import {
  CustomEditor, initTheme, InteractiveMode,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { getEditorTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import { collectToolLabels } from "../tool-labels.ts";
import qol from "./index.ts";

initTheme("dark");

const up = "\x1b[A";
type Handler = (event: any, ctx: ExtensionCommandContext) => unknown;

function prototypeState() {
  return {
    add: CustomEditor.prototype.addToHistory,
    handle: CustomEditor.prototype.handleInput,
    ownAdd: Object.hasOwn(CustomEditor.prototype, "addToHistory"),
  };
}

function fixture(t: TestContext, config?: Record<string, unknown>) {
  const { root, restore } = isolateAgentDirSync("qol-lifecycle-test-");
  const dataPath = join(root, "golden-ratio");
  const configPath = join(dataPath, "config.json");
  const historyPath = join(dataPath, "qol", "history.jsonl");
  const original = prototypeState();
  const notifications: { message: string; type: string }[] = [];
  const sent: { message: Record<string, unknown>; options: Record<string, unknown> | undefined }[] = [];
  const tools = new Map<string, ToolDefinition>();
  const branch: unknown[] = [];
  const rendered: string[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      restore();
    }
  });
  if (config !== undefined) {
    mkdirSync(dataPath, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config));
  }
  return {
    dataPath, configPath, historyPath, original, notifications, sent, branch, rendered,
    runtime(mode: ExtensionContext["mode"] = "tui") {
      const handlers = new Map<string, Handler[]>();
      const listeners = new Map<string, (value: unknown) => void>();
      const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
      let reloads = 0;
      const ctx = {
        mode,
        cwd: process.cwd(),
        sessionManager: {
          getSessionId: () => "qol-test", getSessionFile: () => undefined, getEntries: () => [],
          getBranch: () => branch,
        },
        isIdle: () => true,
        ui: {
          notify: (message: string, type: string) => { notifications.push({ message, type }); },
          custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value?: unknown) => void) => { render(width: number): readonly string[] }) =>
            new Promise((resolve) => {
              const done = (value?: unknown) => resolve(value);
              const component = factory(
                { terminal: { rows: 24 }, requestRender() {} },
                { fg: (_color: string, text: string) => text, bold: (text: string) => text, italic: (text: string) => text },
                KeybindingsManager.create(),
                done,
              );
              rendered.push(...component.render(100).map(stripTerminalSequences));
              done();
            }),
        },
        reload: async () => { reloads++; },
      } as unknown as ExtensionCommandContext;
      const pi = {
        on: (event: string, handler: Handler) => {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        events: {
          on: (event: string, listener: (value: unknown) => void) => listeners.set(event, listener),
          emit: (event: string, value: unknown) => listeners.get(event)?.(value),
        },
        registerToolRenderer() {},
        registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
          commands.set(name, command);
        },
        registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
        sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => { sent.push({ message, options }); },
        getSettings: () => ({}),
        getThinkingLevel: () => "off",
      } as unknown as ExtensionAPI;
      qol(pi);
      const emit = async (event: string, payload: unknown) => {
        let result: unknown;
        for (const handler of handlers.get(event) ?? []) {
          const value = await handler(payload, ctx);
          if (value !== undefined) result = value;
        }
        return result;
      };
      const runtime = {
        ctx,
        labelFor: collectToolLabels(pi),
        tool: (name: string) => tools.get(name),
        command: (name: string) => commands.get(name),
        reloads: () => reloads,
        emit,
        start: async (reason = "startup") => { await emit("session_start", { reason }); },
        shutdown: async (reason = "quit") => { await emit("session_shutdown", { reason }); },
        settings() {
          const items: SettingsItem[] = [];
          listeners.get(SETTINGS)!(items);
          return items;
        },
      };
      cleanups.push(() => runtime.shutdown());
      return runtime;
    },
  };
}

const qolConfig = (overrides: Partial<Record<"history" | "shellEdits" | "bashqol" | "repeatGuard" | "autoResume", boolean>> = {}) => ({
  history: true,
  shellEdits: true,
  bashqol: true,
  repeatGuard: false,
  autoResume: false,
  ...overrides,
});

function editor() {
  const input = new CustomEditor(
    {
      terminal: { rows: 24, write() {} }, requestRender() {},
      getShowHardwareCursor: () => false, setShowHardwareCursor() {},
    } as unknown as TUI,
    getEditorTheme(), KeybindingsManager.create(),
  );
  input.onSubmit = (text) => { input.addToHistory(text); };
  return input;
}

function press(input: CustomEditor, key: string): string {
  input.render(80);
  input.handleInput(key);
  return input.getText();
}

function journal(path: string): unknown[] {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line): unknown => JSON.parse(line));
}

test("TUI history defaults on and submissions survive shutdown, new sessions, and reload runtimes", async (t) => {
  const f = fixture(t);
  const saved: string[] = [];
  for (const [startReason, shutdownReason] of [["startup", "new"], ["new", "reload"], ["reload", "quit"]] as const) {
    const runtime = f.runtime();
    const input = editor();
    assert.deepEqual(prototypeState(), f.original, "extension registration alone does not install history");
    await runtime.start(startReason);
    assert.notEqual(CustomEditor.prototype.addToHistory, f.original.add);
    assert.notEqual(CustomEditor.prototype.handleInput, f.original.handle);
    if (!saved.length) {
      assert.equal(press(input, up), "");
      assert.equal(existsSync(f.historyPath), false);
    } else {
      for (const text of saved.toReversed()) assert.equal(press(input, up), text);
      assert.deepEqual(journal(f.historyPath), saved, "a replacement runtime does not journal hydration");
    }
    const text = `${startReason} prompt`;
    input.setText(text);
    assert.equal(press(input, "\r"), "");
    saved.push(text);
    assert.deepEqual(journal(f.historyPath), saved, "the native submission callback saves before shutdown");
    const bytes = readFileSync(f.historyPath, "utf8");
    await runtime.shutdown(shutdownReason);
    await runtime.shutdown(shutdownReason);
    assert.deepEqual(prototypeState(), f.original);
    input.addToHistory("local after shutdown");
    assert.equal(readFileSync(f.historyPath, "utf8"), bytes);
  }
  assert.equal(existsSync(f.configPath), false, "default startup does not need to write settings");
  assert.deepEqual(f.notifications, []);
});

test("the shared settings contribution persists the history toggle, preserves other config, and survives restart", async (t) => {
  const initial = { piutify: { palette: "terminal" }, qol: { other: "retained" } };
  const f = fixture(t, initial);
  const runtime = f.runtime();
  await runtime.start();
  const input = editor();
  input.addToHistory("persisted while enabled");
  const bytes = readFileSync(f.historyPath, "utf8");
  const item = runtime.settings().find((entry) => entry.id === "qol.history");
  assert.ok(item, "qol contributes the toggle to the shared /gr menu");
  assert.match(item.label, /on$/);
  await item.open(runtime.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: false }),
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.history")!.label, /off$/);
  assert.deepEqual(prototypeState(), f.original, "disabling history immediately removes the adapter");
  input.addToHistory("local while disabled");
  assert.equal(press(editor(), up), "");
  assert.equal(readFileSync(f.historyPath, "utf8"), bytes);
  await runtime.shutdown("new");

  const restarted = f.runtime();
  await restarted.start("new");
  assert.deepEqual(prototypeState(), f.original);
  const off = restarted.settings().find((entry) => entry.id === "qol.history");
  assert.ok(off);
  assert.match(off.label, /off$/);
  const disabled = editor();
  assert.equal(press(disabled, up), "");
  disabled.addToHistory("local in disabled runtime");
  assert.equal(readFileSync(f.historyPath, "utf8"), bytes);

  await off.open(restarted.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: true }),
  });
  assert.match(restarted.settings().find((entry) => entry.id === "qol.history")!.label, /on$/);
  const enabled = editor();
  assert.equal(press(enabled, up), "persisted while enabled");
  enabled.addToHistory("persisted after enabling");
  assert.deepEqual(journal(f.historyPath), ["persisted while enabled", "persisted after enabling"]);
  assert.deepEqual(f.notifications, []);
});

test("RPC, JSON, and print runtimes never patch editors or write history or settings", async (t) => {
  const f = fixture(t);
  for (const mode of ["rpc", "json", "print"] as const) {
    const runtime = f.runtime(mode);
    await runtime.start();
    assert.deepEqual(prototypeState(), f.original);
    const input = editor();
    assert.equal(press(input, up), "");
    input.setText(`${mode} prompt`);
    assert.equal(press(input, "\r"), "");
    assert.equal(press(input, up), `${mode} prompt`, "native local history still works");
    await runtime.shutdown();
    assert.deepEqual(prototypeState(), f.original);
    assert.equal(existsSync(f.dataPath), false);
  }
  assert.deepEqual(f.notifications, []);
});

for (const source of ["config", "history"] as const) {
  test(`${source} read failure warns during startup and leaves native editors unpatched`, async (t) => {
    const f = fixture(t);
    const failedPath = source === "config" ? f.configPath : f.historyPath;
    mkdirSync(failedPath, { recursive: true });
    const runtime = f.runtime();
    await runtime.start();
    assert.deepEqual(prototypeState(), f.original);
    assert.equal(f.notifications.length, 1);
    assert.equal(f.notifications[0]!.type, "warning");
    assert.match(f.notifications[0]!.message, /^qol: /);
    const input = editor();
    input.addToHistory("local after failed startup");
    assert.equal(press(input, up), "local after failed startup");
    assert.deepEqual(readdirSync(failedPath), []);
    if (source === "config") assert.equal(existsSync(f.historyPath), false);
    else assert.equal(existsSync(f.configPath), false);
    await runtime.shutdown();
    assert.deepEqual(prototypeState(), f.original);
    assert.equal(f.notifications.length, 1);
  });
}

test("shell edit counts default on, persist independently, and stop outside TUI sessions", async (t) => {
  const initial = { piutify: { palette: "terminal" }, qol: { history: false, other: "retained" } };
  const f = fixture(t, initial);
  const args = Object.freeze({ command: "echo first > a.txt" });
  const runtime = f.runtime();
  assert.equal(runtime.labelFor("bash", args), undefined);
  await runtime.start();
  assert.deepEqual(runtime.labelFor("bash", args), { name: "edit", detail: "a.txt ≈ +1 · via bash" });
  assert.equal(readFileSync(f.configPath, "utf8"), JSON.stringify(initial));
  const toggle = runtime.settings().find((entry) => entry.id === "qol.shellEdits");
  assert.ok(toggle);
  assert.match(toggle.label, /on$/);
  await toggle.open(runtime.ctx);
  assert.equal(runtime.labelFor("bash", args), undefined);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: false, shellEdits: false }),
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.shellEdits")!.label, /off$/);
  await runtime.shutdown("new");

  const restarted = f.runtime();
  await restarted.start("new");
  assert.equal(restarted.labelFor("bash", args), undefined);
  await restarted.settings().find((entry) => entry.id === "qol.shellEdits")!.open(restarted.ctx);
  assert.deepEqual(restarted.labelFor("powershell", args), { name: "edit", detail: "a.txt ≈ +1 · via powershell" });
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: false, shellEdits: true }),
  });
  await restarted.shutdown();
  assert.equal(restarted.labelFor("bash", args), undefined);
  assert.deepEqual(prototypeState(), f.original);
  assert.equal(existsSync(f.historyPath), false);

  for (const mode of ["rpc", "json", "print"] as const) {
    const nonTerminal = f.runtime(mode);
    await nonTerminal.start();
    assert.equal(nonTerminal.labelFor("bash", args), undefined);
    await nonTerminal.shutdown();
  }
  assert.deepEqual(f.notifications, []);
});

function timeoutDescription(tool: ToolDefinition): string {
  const parameters = tool.parameters as unknown as { properties: { timeout: { description: string } } };
  return parameters.properties.timeout.description;
}

test("bash qol defaults on, persists independently, and never overrides the bash tool when disabled", async (t) => {
  const initial = { piutify: { palette: "terminal" }, qol: { history: false, other: "retained" } };
  const f = fixture(t, initial);
  const runtime = f.runtime();
  const tool = runtime.tool("bash")!;
  assert.ok(tool.prepareArguments);
  assert.match(timeoutDescription(tool), /default 300/);
  assert.deepEqual(tool.prepareArguments({ cmd: "echo hi" }), { command: "echo hi", timeout: 300 });
  await runtime.start();
  assert.deepEqual(tool.prepareArguments({ cmd: "echo hi" }), { command: "echo hi", timeout: 300 });
  assert.equal(readFileSync(f.configPath, "utf8"), JSON.stringify(initial));
  const toggle = runtime.settings().find((entry) => entry.id === "qol.bashqol");
  assert.ok(toggle);
  assert.match(toggle.label, /on$/);
  await toggle.open(runtime.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: false, bashqol: false }),
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.bashqol")!.label, /off$/);
  assert.equal(runtime.reloads(), 1, "disabling reloads the extension runtime so the override is removed");
  await runtime.shutdown("reload");

  const disabledFixture = fixture(t, { ...initial, qol: { ...initial.qol, bashqol: false } });
  const disabled = disabledFixture.runtime();
  assert.equal(disabled.tool("bash"), undefined, "disabled bashqol registers no bash override");
  await disabled.start();
  assert.equal(disabled.tool("bash"), undefined);
  assert.match(disabled.settings().find((entry) => entry.id === "qol.bashqol")!.label, /off$/);
  await disabled.settings().find((entry) => entry.id === "qol.bashqol")!.open(disabled.ctx);
  assert.deepEqual(JSON.parse(readFileSync(disabledFixture.configPath, "utf8")), {
    piutify: initial.piutify, qol: qolConfig({ history: false, bashqol: true }),
  });
  const raw = { cmd: "echo hi" };
  const enabledTool = disabled.tool("bash");
  assert.ok(enabledTool, "enabling bashqol registers the override immediately");
  assert.deepEqual(enabledTool.prepareArguments!(raw), { command: "echo hi", timeout: 300 });
  assert.match(timeoutDescription(enabledTool), /default 300/);
  await disabled.shutdown();

  for (const mode of ["rpc", "json", "print"] as const) {
    const nonTerminal = f.runtime(mode);
    const nonTerminalTool = nonTerminal.tool("bash")!;
    await nonTerminal.start();
    assert.deepEqual(nonTerminalTool.prepareArguments!({ cmd: "echo hi" }), { command: "echo hi", timeout: 300 });
    await nonTerminal.shutdown();
  }

  const off = fixture(t, { qol: { bashqol: false } });
  const offRuntime = off.runtime("rpc");
  assert.equal(offRuntime.tool("bash"), undefined);
  await offRuntime.start();
  assert.equal(offRuntime.tool("bash"), undefined);
  await offRuntime.shutdown();
  assert.deepEqual(f.notifications, []);
  assert.deepEqual(off.notifications, []);
});

test("repeat guard is off by default, configurable, persisted, and documented by the settings item", async (t) => {
  const initial = { qol: { history: false, other: "retained" } };
  const f = fixture(t, initial);
  const runtime = f.runtime();
  await runtime.start();
  const input = { command: "false", timeout: 300 };
  const failed = async () => runtime.emit("tool_result", {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "call",
    input,
    content: [{ type: "text", text: "exit 1" }],
    isError: true,
  });
  const call = async () => runtime.emit("tool_call", {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "call",
    input,
  }) as { block?: boolean } | undefined;
  await failed();
  assert.equal(await call(), undefined, "repeat guard is disabled by default");
  const toggle = runtime.settings().find((entry) => entry.id === "qol.repeatGuard");
  assert.ok(toggle);
  assert.match(toggle.label, /off$/);
  await toggle.open(runtime.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    qol: qolConfig({ history: false, repeatGuard: true }),
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.repeatGuard")!.label, /on$/);
  await failed();
  assert.equal((await call())?.block, true, "enabling the setting blocks identical retries");
  await runtime.shutdown("new");

  const restarted = f.runtime();
  await restarted.start("new");
  assert.match(restarted.settings().find((entry) => entry.id === "qol.repeatGuard")!.label, /on$/);
  await restarted.settings().find((entry) => entry.id === "qol.repeatGuard")!.open(restarted.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    qol: qolConfig({ history: false, repeatGuard: false }),
  });
  await restarted.shutdown();
  assert.deepEqual(f.notifications, []);
});

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

function processGone(pid: number): boolean {
  return !existsSync(`/proc/${pid}`);
}

const linux = process.platform === "linux";

async function startBackgroundJob(runtime: ReturnType<ReturnType<typeof fixture>["runtime"]>, pidFile: string): Promise<number> {
  const tool = runtime.tool("bash");
  assert.ok(tool);
  await tool.execute(
    "bg-call",
    { command: `sleep 300 & echo $! > '${pidFile}'` },
    undefined,
    undefined,
    runtime.ctx as never,
  );
  return Number(readFileSync(pidFile, "utf8").trim());
}

test("/jobs lists and kills tracked background jobs", { skip: !linux }, async (t) => {
  const f = fixture(t);
  const runtime = f.runtime("rpc");
  await runtime.start();
  const dir = mkdtempSync(join(tmpdir(), "qol-jobs-"));
  const pidFile = join(dir, "bg.pid");
  t.after(() => {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const pid = await startBackgroundJob(runtime, pidFile);
  const jobs = runtime.command("jobs");
  assert.ok(jobs);
  await jobs.handler("", runtime.ctx);
  assert.match(f.notifications.at(-1)!.message, new RegExp(`${pid} sleep 300`));
  await jobs.handler(`kill ${pid}`, runtime.ctx);
  assert.match(f.notifications.at(-1)!.message, new RegExp(`killed background job ${pid}`));
  await waitFor(() => processGone(pid));
  await jobs.handler("", runtime.ctx);
  assert.equal(f.notifications.at(-1)!.message, "no background jobs");
  await runtime.shutdown();
});

test("agent_settled kills tracked background jobs", { skip: !linux }, async (t) => {
  const f = fixture(t);
  const runtime = f.runtime("rpc");
  await runtime.start();
  const dir = mkdtempSync(join(tmpdir(), "qol-settle-"));
  const pidFile = join(dir, "bg.pid");
  t.after(() => {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const pid = await startBackgroundJob(runtime, pidFile);
  assert.equal(processGone(pid), false);
  await runtime.emit("agent_settled", { type: "agent_settled", aborted: false });
  await waitFor(() => processGone(pid));
  assert.equal(processGone(pid), true);
  await runtime.shutdown();
});

test("TUI sessions replace /copy with the message menu and restore the native handler on shutdown", async (t) => {
  const f = fixture(t);
  f.branch.push({ type: "message", id: "u1", parentId: null, timestamp: 0, message: { role: "user", content: "reuse me" } });
  const native = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "handleCopyCommand")!.value;
  const runtime = f.runtime();
  await runtime.start();
  const patched = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "handleCopyCommand")!.value;
  assert.notEqual(patched, native);
  await patched.call({}, undefined);
  assert.ok(f.rendered.some((line) => line.includes("Copy Message")));
  assert.ok(f.rendered.some((line) => line.includes("user: reuse me")));
  await runtime.shutdown();
  assert.equal(Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "handleCopyCommand")!.value, native);
  assert.deepEqual(f.notifications, []);
});

test("/continue resumes without a user message and stays available while auto-resume is off", async (t) => {
  const f = fixture(t, { qol: { autoResume: false } });
  const runtime = f.runtime();
  await runtime.start();
  const command = runtime.command("continue");
  assert.ok(command);
  await command.handler("", runtime.ctx);
  assert.deepEqual(f.sent, [{
    message: { customType: "golden-ratio:auto-resume", content: "", display: false },
    options: { triggerTurn: true },
  }]);
  await runtime.shutdown();
  assert.deepEqual(f.notifications, []);
});

test("auto-resume is off by default, persisted, and resumes every failed run while enabled", async (t) => {
  const initial = { qol: { history: false, other: "retained" } };
  const f = fixture(t, initial);
  const runtime = f.runtime();
  await runtime.start();
  const fail = async () => {
    await runtime.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
    await runtime.emit("agent_settled", { type: "agent_settled", aborted: false });
  };
  await fail();
  assert.equal(f.sent.length, 0, "auto-resume is disabled by default");
  const toggle = runtime.settings().find((entry) => entry.id === "qol.autoResume");
  assert.ok(toggle);
  assert.match(toggle.label, /off$/);
  await toggle.open(runtime.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    qol: qolConfig({ history: false, autoResume: true }),
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.autoResume")!.label, /on$/);
  await fail();
  await fail();
  assert.equal(f.sent.length, 2, "consecutive failures keep resuming");
  assert.deepEqual(f.sent.at(-1), {
    message: { customType: "golden-ratio:auto-resume", content: "", display: false },
    options: { triggerTurn: true },
  });
  await runtime.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
  await runtime.emit("agent_settled", { type: "agent_settled", aborted: true });
  assert.equal(f.sent.length, 2, "a user abort stops the retry loop");
  await runtime.shutdown("new");

  const restarted = f.runtime();
  await restarted.start("new");
  assert.match(restarted.settings().find((entry) => entry.id === "qol.autoResume")!.label, /on$/);
  await restarted.settings().find((entry) => entry.id === "qol.autoResume")!.open(restarted.ctx);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    qol: qolConfig({ history: false, autoResume: false }),
  });
  await restarted.shutdown();
  assert.deepEqual(f.notifications, []);
});


test("an unreadable config fails closed for every qol feature on session_start", async (t) => {
  const f = fixture(t, { qol: qolConfig({ autoResume: true, repeatGuard: true }) });
  const runtime = f.runtime();
  await runtime.start();
  assert.notEqual(CustomEditor.prototype.addToHistory, f.original.add);
  assert.equal(runtime.labelFor("bash", Object.freeze({ command: "echo first > a.txt" }))?.name, "edit");
  const fail = async () => {
    await runtime.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
    await runtime.emit("agent_settled", { type: "agent_settled", aborted: false });
  };
  await fail();
  assert.equal(f.sent.length, 1, "auto-resume is on before the config becomes unreadable");
  writeFileSync(f.configPath, "{ invalid json");
  f.notifications.length = 0;
  await runtime.start("new");
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0]!.message, /^qol: /);
  assert.equal(prototypeState().add, f.original.add, "history is torn down when config fails closed");
  assert.equal(runtime.labelFor("bash", Object.freeze({ command: "echo first > a.txt" })), undefined);
  assert.match(runtime.settings().find((entry) => entry.id === "qol.autoResume")!.label, /off$/);
  assert.match(runtime.settings().find((entry) => entry.id === "qol.repeatGuard")!.label, /off$/);
  await fail();
  assert.equal(f.sent.length, 1, "auto-resume stays off while config is unreadable");
  await runtime.shutdown();
});

test("qol feature decisions follow external config edits without a session_start", async (t) => {
  const f = fixture(t, { qol: qolConfig({ history: false, shellEdits: false, repeatGuard: false }) });
  const runtime = f.runtime();
  await runtime.start();
  const args = Object.freeze({ command: "echo first > a.txt" });
  assert.equal(runtime.labelFor("bash", args), undefined);
  assert.match(runtime.settings().find((entry) => entry.id === "qol.shellEdits")!.label, /off$/);
  writeFileSync(f.configPath, JSON.stringify({ qol: qolConfig({ history: false, shellEdits: true, repeatGuard: true }) }));
  assert.equal(runtime.labelFor("bash", args)?.name, "edit");
  assert.match(runtime.settings().find((entry) => entry.id === "qol.shellEdits")!.label, /on$/);
  assert.match(runtime.settings().find((entry) => entry.id === "qol.repeatGuard")!.label, /on$/);
  await runtime.shutdown();
});
