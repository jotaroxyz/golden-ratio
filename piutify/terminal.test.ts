import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { openProjectTerminal } from "./session-service.ts";

const windowsCwd = "C:\\work space\\repo & %PATH% ! ^ (x) $value `name`; new-tab 界";
const unixCwd = "/work space/-repo; $(touch unwanted) & `command` 'quoted' \"double\"\n界";
const failure = (code: string) => Object.assign(new Error(`launch failed: ${code}`), { code });

function fixture(t: TestContext, platform: NodeJS.Platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  class Launch extends EventEmitter {
    readonly unref = t.mock.fn();
  }
  const launches: Launch[] = [];
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = new Launch();
    launches.push(child);
    return child as unknown as ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { spawn, launches };
}

const options = (cwd: string, windowsHide = false) => ({
  cwd, detached: true, stdio: "ignore", shell: false, windowsHide,
});

test("Windows Terminal explicitly opens a new window and keeps cwd out of its command parser", { timeout: 1000 }, async (t) => {
  const f = fixture(t, "win32");
  let settled = false;
  const opened = openProjectTerminal(windowsCwd).then(() => { settled = true; });
  assert.deepEqual(f.spawn.mock.calls[0]?.arguments, [
    "wt.exe", ["-w", "new", "new-tab", "-d", "."], options(windowsCwd),
  ]);
  await Promise.resolve();
  assert.equal(settled, false, "returning a child object does not confirm a successful spawn");
  const child = f.launches[0]!;
  child.emit("spawn");
  await opened;
  assert.equal(child.unref.mock.callCount(), 1);
  assert.equal(f.spawn.mock.callCount(), 1, "the interactive terminal need not exit");
});

for (const synchronous of [false, true]) {
  test(`missing wt.exe opens a separate PowerShell window (${synchronous ? "synchronous" : "asynchronous"} failure)`, { timeout: 1000 }, async (t) => {
    const f = fixture(t, "win32");
    if (synchronous) f.spawn.mock.mockImplementationOnce(() => { throw failure("ENOENT"); });
    let settled = false;
    const opened = openProjectTerminal(windowsCwd).then(() => { settled = true; });
    if (!synchronous) f.launches[0]!.emit("error", failure("ENOENT"));
    await Promise.resolve();
    assert.deepEqual(f.spawn.mock.calls[1]?.arguments, [
      "powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Start-Process powershell.exe -WorkingDirectory $PWD.ProviderPath -ErrorAction Stop",
      ], options(windowsCwd, true),
    ]);
    const launcher = f.launches.at(-1)!;
    launcher.emit("spawn");
    await Promise.resolve();
    assert.equal(launcher.unref.mock.callCount(), 1);
    assert.equal(settled, false, "wait for the launcher, not the new interactive PowerShell");
    launcher.emit("exit", 0, null);
    await opened;
    assert.equal(f.spawn.mock.callCount(), 2);
  });
}

for (const synchronous of [false, true]) {
  test(`Windows preserves ${synchronous ? "synchronous" : "asynchronous"} spawn errors without falling back`, { timeout: 1000 }, async (t) => {
    const f = fixture(t, "win32");
    const error = failure("EACCES");
    if (synchronous) f.spawn.mock.mockImplementation(() => { throw error; });
    const rejected = assert.rejects(openProjectTerminal(windowsCwd), (caught: unknown) => caught === error);
    if (!synchronous) f.launches[0]!.emit("error", error);
    await rejected;
    assert.equal(f.spawn.mock.callCount(), 1);
  });
}

for (const outcome of ["spawn error", "exit failure", "signal"] as const) {
  test(`Windows propagates native fallback ${outcome}`, { timeout: 1000 }, async (t) => {
    const f = fixture(t, "win32");
    const opened = openProjectTerminal(windowsCwd);
    const error = failure("ENOENT");
    const rejected = assert.rejects(opened, outcome === "spawn error"
      ? (caught: unknown) => caught === error
      : outcome === "exit failure" ? /powershell\.exe failed \(exit 1\)/ : /powershell\.exe failed \(SIGTERM\)/);
    f.launches[0]!.emit("error", failure("ENOENT"));
    await Promise.resolve();
    const launcher = f.launches[1]!;
    if (outcome === "spawn error") launcher.emit("error", error);
    else {
      launcher.emit("spawn");
      launcher.emit("exit", outcome === "exit failure" ? 1 : null, outcome === "signal" ? "SIGTERM" : null);
      assert.equal(launcher.unref.mock.callCount(), 1);
    }
    await rejected;
    assert.equal(f.spawn.mock.callCount(), 2);
  });
}

test("macOS opens a separate Terminal instance with cwd as data and waits only for open", { timeout: 1000 }, async (t) => {
  const f = fixture(t, "darwin");
  let settled = false;
  const opened = openProjectTerminal(unixCwd).then(() => { settled = true; });
  assert.deepEqual(f.spawn.mock.calls[0]?.arguments, [
    "/usr/bin/open", ["-n", "-a", "Terminal", "."], options(unixCwd, true),
  ]);
  const launcher = f.launches[0]!;
  launcher.emit("spawn");
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(launcher.unref.mock.callCount(), 1);
  launcher.emit("exit", 0, null);
  await opened;
});

test("macOS reports a failed application launch after open successfully spawns", { timeout: 1000 }, async (t) => {
  const f = fixture(t, "darwin");
  const rejected = assert.rejects(openProjectTerminal(unixCwd), /\/usr\/bin\/open failed \(exit 1\)/);
  const launcher = f.launches[0]!;
  launcher.emit("spawn");
  launcher.emit("exit", 1, null);
  await rejected;
});

test("Linux opens the default terminal in cwd without waiting for its shell to exit", { timeout: 1000 }, async (t) => {
  const f = fixture(t, "linux");
  const opened = openProjectTerminal(unixCwd);
  assert.deepEqual(f.spawn.mock.calls[0]?.arguments, [
    "x-terminal-emulator", [], options(unixCwd),
  ]);
  const child = f.launches[0]!;
  child.emit("spawn");
  await opened;
  assert.equal(child.unref.mock.callCount(), 1);
});

test("Linux reports a missing default terminal", { timeout: 1000 }, async (t) => {
  const f = fixture(t, "linux");
  const error = failure("ENOENT");
  const rejected = assert.rejects(openProjectTerminal(unixCwd), (caught: unknown) => caught === error);
  f.launches[0]!.emit("error", error);
  await rejected;
  assert.equal(f.spawn.mock.callCount(), 1);
});

test("unsupported platforms reject without attempting a launch", async (t) => {
  const f = fixture(t, "aix");
  await assert.rejects(openProjectTerminal(unixCwd), /unsupported on aix/);
  assert.equal(f.spawn.mock.callCount(), 0);
});
