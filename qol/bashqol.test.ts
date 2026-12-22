import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import {
  createPowerShellToolDefinition,
  type AgentToolResult, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createPowerShellqolDefinition, registerBashqol, registerPowerShellqol,
} from "./bashqol.ts";

const unix = process.platform !== "win32";

interface Settings {
  shellPath?: string;
  shellCommandPrefix?: string;
}

function text(result: AgentToolResult<unknown>): string {
  return result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function structured(result: AgentToolResult<unknown>): { output?: string; exit_code?: number; truncated?: boolean } {
  return (result as unknown as { structuredContent: { output?: string; exit_code?: number; truncated?: boolean } }).structuredContent;
}

function timeoutDescription(definition: { parameters: unknown }): string {
  const parameters = definition.parameters as { properties: { timeout: { description: string } } };
  return parameters.properties.timeout.description;
}

function fixture(settings: Settings = {}, initialEnabled = true) {
  const state = { enabled: initialEnabled };
  let registered: ToolDefinition | undefined;
  let registrations = 0;
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered = tool;
      registrations++;
    },
    getSettings: () => settings,
  } as unknown as ExtensionAPI;
  const refresh = registerBashqol(pi, () => state.enabled);
  if (initialEnabled) assert.ok(registered);
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => "bashqol-test", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  const run = async (raw: unknown, onUpdate?: (partial: AgentToolResult<unknown>) => void) => {
    assert.ok(registered);
    const prepared = registered.prepareArguments!(raw);
    const call = { name: "bash", arguments: prepared } as ToolCall;
    const params = validateToolArguments(registered, call) as Record<string, unknown>;
    const result = await registered.execute("bashqol-call", params, undefined, onUpdate, ctx);
    return { prepared, params, result };
  };
  return {
    get definition(): ToolDefinition {
      assert.ok(registered);
      return registered;
    },
    get registered(): ToolDefinition | undefined { return registered; },
    get registrations(): number { return registrations; },
    state, refresh, run,
  };
}

test("aliases, numeric timeout strings, and the default timeout flow through validation", async () => {
  const f = fixture();
  assert.deepEqual(f.definition.prepareArguments!({ cmd: "echo hi" }), { command: "echo hi", timeout: 300 });
  assert.deepEqual(f.definition.prepareArguments!({ script: "pwd", timeout_seconds: "12" }), { command: "pwd", timeout: 12 });
  assert.throws(() => f.definition.prepareArguments!({ cmd: "echo", timeount_sec: "later" }), /bash: timeout must be a number/);
  const { result } = await f.run({ cmd: "printf 'ok\\n'", timeout_seconds: "5" });
  assert.equal(text(result), "ok\n");
  assert.equal(structured(result).exit_code, 0);
});

test("the timeout schema description states the default and registration follows the toggle", () => {
  const f = fixture();
  assert.equal(f.definition.defaultActive, false);
  assert.match(timeoutDescription(f.definition), /default 300/);
  assert.equal(f.registrations, 1);
  f.state.enabled = false;
  f.refresh();
  assert.equal(f.registrations, 1, "disabling an already registered override does not register again");
  f.state.enabled = true;
  f.refresh();
  assert.equal(f.registrations, 1);
});

test("disabled bashqol does not register a bash override and enabling later registers once", () => {
  const f = fixture({}, false);
  assert.equal(f.registered, undefined);
  assert.equal(f.registrations, 0);
  f.refresh();
  assert.equal(f.registrations, 0);
  f.state.enabled = true;
  f.refresh();
  assert.ok(f.registered);
  assert.equal(f.registrations, 1);
  assert.match(timeoutDescription(f.registered), /default 300/);
});

test("disabled bashqol uses the host's normalized shellPath", { skip: !unix }, async () => {
  const f = fixture({ shellPath: "~/bashqol-missing-shell" });
  f.state.enabled = false;
  f.refresh();
  await assert.rejects(
    f.run({ command: "echo hi" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Custom shell path not found/);
      assert.ok(error.message.includes(join(homedir(), "bashqol-missing-shell")), "shellPath is normalized like pi's getShellPath()");
      assert.ok(!error.message.includes("~/"), "the tilde is expanded");
      return true;
    },
  );
});

test("shellPath accepts file URLs like the host shell tool", { skip: !unix }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-file-url-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shell = join(dir, "custom-bash");
  writeFileSync(shell, "#!/bin/sh\nexec /bin/bash \"$@\"\n");
  chmodSync(shell, 0o755);
  const f = fixture({ shellPath: pathToFileURL(shell).href });
  const { result } = await f.run({ command: "printf 'file-url-ok\\n'" });
  assert.equal(text(result), "file-url-ok\n");
});

test("an aliased timeout overrides the default and reports pi's timeout message", async () => {
  const f = fixture();
  await assert.rejects(f.run({ command: "sleep 5", timeout_seconds: "0.25" }), /Command timed out after 0\.25 seconds/);
});

test("progress updates collapse in results, partial updates, and structured output", async () => {
  const f = fixture();
  const updates: string[] = [];
  const command = `printf 'Downloading 10%%\\rDownloading 20%%\\rDownloading 100%%\\nDone\\nWARNING kept\\n'`;
  const { result } = await f.run({ command }, (partial) => { updates.push(text(partial)); });
  assert.equal(text(result), "Downloading 100%\nDone\nWARNING kept\n");
  assert.equal(structured(result).output, "Downloading 100%\nDone\nWARNING kept\n");
  assert.ok(updates.length > 0, "partial updates were emitted");
  assert.ok(updates.every((update) => !update.includes("Downloading 10%")));
});

test("ANSI sequences are stripped and repeated lines are folded after progress cleanup", async () => {
  const f = fixture();
  const command = `printf '\\033[32mDownloading 10%%\\rDownloading 100%%\\033[0m\\n\\033[31mWARN\\033[0m\\nWARN\\n'`;
  const { result } = await f.run({ command });
  assert.equal(text(result), "Downloading 100%\n[2x] WARN\n");
});

test("shell settings are honored", { skip: !unix }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shell = join(dir, "custom-bash");
  writeFileSync(shell, '#!/bin/sh\nexport CUSTOM_SHELL=1\nexec /bin/bash "$@"\n');
  chmodSync(shell, 0o755);
  const f = fixture({ shellPath: shell, shellCommandPrefix: "GREETING=hello" });
  const { result } = await f.run({ command: `printf '%s %s\\n' "$CUSTOM_SHELL" "$GREETING"` });
  assert.equal(text(result), "1 hello\n");
});

test("disabling bashqol restores built-in argument validation and raw output", async () => {
  const f = fixture();
  f.state.enabled = false;
  const raw = { command: "echo hi" };
  assert.equal(f.definition.prepareArguments!(raw), raw);
  assert.throws(
    () => validateToolArguments(f.definition, {
      name: "bash",
      arguments: f.definition.prepareArguments!({ cmd: "echo hi" }),
    } as ToolCall),
    /Validation failed for tool "bash"/,
  );
  const { result, params } = await f.run({ command: `printf 'Downloading 10%%\\rDownloading 20%%\\n'` });
  assert.equal(params.timeout, undefined);
  assert.equal(text(result), "Downloading 10%\rDownloading 20%\n");
});

test("powershell override shares argument normalization, default timeout, and schema refresh", () => {
  const template = createPowerShellToolDefinition(process.cwd());
  let enabled = true;
  const definition = createPowerShellqolDefinition(template, () => enabled);
  assert.equal(definition.defaultActive, false);
  assert.match(timeoutDescription(definition), /default 300/);
  assert.deepEqual(definition.prepareArguments!({ cmd: "Get-ChildItem" }), { command: "Get-ChildItem", timeout: 300 });
  assert.deepEqual(definition.prepareArguments!({ script: "dir", timeout_seconds: "5" }), { command: "dir", timeout: 5 });
  assert.throws(() => definition.prepareArguments!({ command: "dir", timeout: "soon" }), /powershell: timeout must be a number/);
  enabled = false;
  const raw = { cmd: "dir" };
  assert.equal(definition.prepareArguments!(raw), raw);
  const disabled = createPowerShellqolDefinition(template, () => false);
  assert.match(timeoutDescription(disabled), /no default timeout/);
});

test("the powershell override is not registered outside Windows", { skip: process.platform === "win32" }, () => {
  let registrations = 0;
  const pi = {
    registerTool() { registrations++; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const refresh = registerPowerShellqol(pi, () => true);
  refresh();
  assert.equal(registrations, 0);
});
