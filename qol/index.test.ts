import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CustomEditor, initTheme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { getEditorTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import { collectToolLabels } from "../tool-labels.ts";
import qol from "./index.ts";

initTheme("dark");

const up = "\x1b[A";
type Handler = (event: { reason: string }, ctx: ExtensionContext) => void | Promise<void>;

function prototypeState() {
  return {
    add: CustomEditor.prototype.addToHistory,
    handle: CustomEditor.prototype.handleInput,
    ownAdd: Object.hasOwn(CustomEditor.prototype, "addToHistory"),
  };
}

function fixture(t: TestContext, config?: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "qol-lifecycle-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const dataPath = join(root, "golden-ratio");
  const configPath = join(dataPath, "config.json");
  const historyPath = join(dataPath, "qol", "history.jsonl");
  const original = prototypeState();
  const notifications: { message: string; type: string }[] = [];
  const cleanups: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  if (config !== undefined) {
    mkdirSync(dataPath, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config));
  }
  return {
    dataPath, configPath, historyPath, original, notifications,
    runtime(mode: ExtensionContext["mode"] = "tui") {
      const handlers = new Map<string, Handler>();
      const listeners = new Map<string, (value: unknown) => void>();
      const ctx = {
        mode,
        ui: { notify: (message: string, type: string) => { notifications.push({ message, type }); } },
      } as unknown as ExtensionCommandContext;
      const pi = {
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        events: {
          on: (event: string, listener: (value: unknown) => void) => listeners.set(event, listener),
          emit: (event: string, value: unknown) => listeners.get(event)?.(value),
        },
        registerToolRenderer() {},
      } as unknown as ExtensionAPI;
      qol(pi);
      const runtime = {
        ctx,
        labelFor: collectToolLabels(pi),
        start: (reason = "startup") => handlers.get("session_start")!({ reason }, ctx),
        shutdown: (reason = "quit") => handlers.get("session_shutdown")!({ reason }, ctx),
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
    ...initial, qol: { ...initial.qol, history: false },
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
    ...initial, qol: { ...initial.qol, history: true },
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
    assert.match(f.notifications[0]!.message, /^qol history: /);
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
    ...initial, qol: { ...initial.qol, shellEdits: false },
  });
  assert.match(runtime.settings().find((entry) => entry.id === "qol.shellEdits")!.label, /off$/);
  await runtime.shutdown("new");

  const restarted = f.runtime();
  await restarted.start("new");
  assert.equal(restarted.labelFor("bash", args), undefined);
  await restarted.settings().find((entry) => entry.id === "qol.shellEdits")!.open(restarted.ctx);
  assert.deepEqual(restarted.labelFor("powershell", args), { name: "edit", detail: "a.txt ≈ +1 · via powershell" });
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), {
    ...initial, qol: { ...initial.qol, shellEdits: true },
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
