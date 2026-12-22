import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TIMEOUT_SECONDS, normalizeShellArguments, shellCommandArgument } from "./shell-args.ts";

test("command and timeout aliases fold into the shell schema shape", () => {
  assert.deepEqual(normalizeShellArguments({ cmd: "ls -la" }), { command: "ls -la", timeout: DEFAULT_TIMEOUT_SECONDS });
  assert.deepEqual(normalizeShellArguments({ script: "pwd", timeout_seconds: 10 }), { command: "pwd", timeout: 10 });
  assert.deepEqual(normalizeShellArguments({ command: "echo", timeoutSeconds: 5 }), { command: "echo", timeout: 5 });
  assert.deepEqual(normalizeShellArguments({ command: "echo", timeout_sec: 7 }), { command: "echo", timeout: 7 });
  assert.deepEqual(normalizeShellArguments({ command: "echo", timeoutSec: 8 }), { command: "echo", timeout: 8 });
  assert.deepEqual(normalizeShellArguments({ command: "echo", timeount_sec: 9 }), { command: "echo", timeout: 9 });
  // canonical names win over aliases, and alias keys never reach validation
  assert.deepEqual(normalizeShellArguments({ command: "real", cmd: "alias", script: "other", timeout: 2, timeout_seconds: 9 }), {
    command: "real",
    timeout: 2,
  });
});

test("numeric timeout strings become seconds and the default fills missing timeouts", () => {
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1", timeout: "30" }), { command: "sleep 1", timeout: 30 });
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1", timeout: " 2.5 " }), { command: "sleep 1", timeout: 2.5 });
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1", timeout: "25s" }), { command: "sleep 1", timeout: 25 });
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1", timeout: "90 seconds" }), { command: "sleep 1", timeout: 90 });
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1", timeout: null }), { command: "sleep 1", timeout: DEFAULT_TIMEOUT_SECONDS });
  assert.deepEqual(normalizeShellArguments({ command: "sleep 1" }), { command: "sleep 1", timeout: DEFAULT_TIMEOUT_SECONDS });
  // unknown extra arguments are left for schema validation, not silently dropped by us
  assert.deepEqual(normalizeShellArguments({ cmd: "echo", cwd: "/tmp" }), {
    command: "echo",
    timeout: DEFAULT_TIMEOUT_SECONDS,
    cwd: "/tmp",
  });
});

test("invalid timeouts and malformed arguments produce descriptive errors", () => {
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: "abc" }), /bash: timeout must be a number of seconds .*got "abc"/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: "" }), /bash: timeout must be a number of seconds/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: "1m" }), /bash: timeout must be a number of seconds/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: 0 }), /bash: timeout must be a positive number of seconds, got 0/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: -5 }), /bash: timeout must be a positive number of seconds, got -5/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: Number.POSITIVE_INFINITY }), /bash: timeout must be a positive number of seconds/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: 10_000_000 }), /bash: timeout must be at most 2147483\.647 seconds/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: true }), /bash: timeout must be a number of seconds, got true/);
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: { seconds: 5 } }), /bash: timeout must be a number of seconds/);
  // the alias's value gets the same conversion
  assert.throws(() => normalizeShellArguments({ cmd: "x", timeout_seconds: "soon" }), /bash: timeout must be a number of seconds/);
  // non-object arguments are handed to schema validation untouched
  assert.equal(normalizeShellArguments("echo hi"), "echo hi");
  assert.deepEqual(normalizeShellArguments(null), null);
});

test("the error prefix names the shell tool", () => {
  assert.throws(() => normalizeShellArguments({ command: "x", timeout: "soon" }, "powershell"), /^Error: powershell: timeout must be a number of seconds/);
  assert.deepEqual(normalizeShellArguments({ cmd: "Get-ChildItem", timeout_seconds: "5" }, "powershell"), {
    command: "Get-ChildItem",
    timeout: 5,
  });
  assert.deepEqual(normalizeShellArguments({ script: "dir" }, "powershell"), {
    command: "dir",
    timeout: DEFAULT_TIMEOUT_SECONDS,
  });
});

test("normalization never mutates the caller's arguments object", () => {
  const raw = Object.freeze({ cmd: "echo", timeout_seconds: "4", extra: Object.freeze({ keep: true }) });
  const normalized = normalizeShellArguments(raw);
  assert.deepEqual(normalized, { command: "echo", timeout: 4, extra: { keep: true } });
  assert.deepEqual(raw, { cmd: "echo", timeout_seconds: "4", extra: { keep: true } });
});


test("command readers share canonical and alias resolution", () => {
  assert.equal(shellCommandArgument({ command: "real", cmd: "alias", script: "other" }), "real");
  assert.equal(shellCommandArgument({ cmd: "echo hi" }), "echo hi");
  assert.equal(shellCommandArgument({ script: "pwd" }), "pwd");
  assert.equal(shellCommandArgument({ command: null, script: "pwd" }), "pwd");
  assert.equal(shellCommandArgument({ command: 42 }), undefined);
  assert.equal(shellCommandArgument(null), undefined);
  assert.equal(shellCommandArgument("echo hi"), undefined);
});
