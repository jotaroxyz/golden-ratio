import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashqolOperations, registerJobsCommand, type BackgroundJob, type BackgroundJobs } from "./bash-process.ts";

const unix = process.platform !== "win32";
const linux = process.platform === "linux";

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

function readPid(path: string): number {
  const pid = Number(readFileSync(path, "utf8").trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `unexpected pid in ${path}`);
  return pid;
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function hostShellTracking(): Promise<{ killTrackedDetachedChildren(): void }> {
  return await import(pathToFileURL(join(getPackageDir(), "dist/utils/shell.js")).href) as {
    killTrackedDetachedChildren(): void;
  };
}

test("operations return exit codes and stream cleaned output", { skip: !unix }, async () => {
  const ops = createBashqolOperations();
  let output = "";
  const result = await ops.exec(
    `printf 'Downloading 10%%\\rDownloading 20%%\\rDownloading 100%%\\nDone\\n'; exit 3`,
    process.cwd(),
    { onData: (data) => { output += data.toString("utf8"); }, timeout: 5 },
  );
  assert.deepEqual(result, { exitCode: 3 });
  assert.equal(output, "Downloading 100%\nDone\n");
});

test("a missing working directory reports the shell error before spawning", { skip: !unix }, async () => {
  const ops = createBashqolOperations();
  await assert.rejects(
    ops.exec("echo hi", join(tmpdir(), "bashqol-missing-cwd"), { onData: () => {}, timeout: 1 }),
    /Working directory does not exist/,
  );
});

test("command timeouts kill the foreground and leave background jobs alive", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-timeout-"));
  const pidFile = join(dir, "bg.pid");
  t.after(() => {
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const survivors: BackgroundJob[] = [];
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  let output = "";
  const started = Date.now();
  await assert.rejects(
    ops.exec(`(while true; do echo tick; sleep 0.05; done) & echo $! > '${pidFile}'; sleep 300`, process.cwd(), {
      onData: (data) => { output += data.toString("utf8"); },
      timeout: 0.3,
    }),
    /timeout:0\.3/,
  );
  assert.ok(Date.now() - started < 3000, "the timeout returns without waiting for the background job");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  assert.match(output, /tick/);
  assert.equal(survivors.length, 1);
  assert.ok(survivors[0]!.members.some((member) => member.pid === pid), "the timed-out job reports its surviving background process");
  // The background job keeps writing to its inherited stdout: the pipe must stay drained, not break.
  await new Promise((resolve) => { setTimeout(resolve, 400); });
  assert.doesNotThrow(() => { process.kill(pid, 0); }, "background job survives the timeout");
});

test("foreground commands that ignore SIGINT are killed on timeout", { skip: !linux }, async (t) => {
  for (const trap of ['trap "" INT', 'trap "" INT QUIT']) {
    const dir = mkdtempSync(join(tmpdir(), "bashqol-ignored-int-"));
    const pidFile = join(dir, "fg.pid");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ops = createBashqolOperations();
    const started = Date.now();
    await assert.rejects(
      ops.exec(`echo $$ > '${pidFile}'; ${trap}; sleep 5`, process.cwd(), {
        onData: () => {},
        timeout: 0.2,
      }),
      /timeout:0\.2/,
    );
    assert.ok(Date.now() - started < 1500, `${trap} ignores SIGINT and is killed without waiting out the grace period`);
    const pid = readPid(pidFile);
    await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
    assert.equal(existsSync(`/proc/${pid}`), false);
  }
});

test("foreground processes that catch SIGINT are killed after the grace period", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-sigkill-"));
  const pidFile = join(dir, "fg.pid");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ops = createBashqolOperations();
  const started = Date.now();
  await assert.rejects(
    ops.exec(`trap 'echo caught' INT; echo $$ > '${pidFile}'; while true; do sleep 0.05; done`, process.cwd(), {
      onData: () => {},
      timeout: 0.25,
    }),
    /timeout:0\.25/,
  );
  assert.ok(Date.now() - started >= 1900, "the SIGINT grace period elapsed before SIGKILL");
  const pid = readPid(pidFile);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});

test("aborting kills the command's process group", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-abort-"));
  const pidFile = join(dir, "fg.pid");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const ops = createBashqolOperations();
  const running = ops.exec(`echo $$ > '${pidFile}'; sleep 300`, process.cwd(), {
    onData: () => {},
    signal: controller.signal,
    timeout: 30,
  });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  controller.abort();
  await assert.rejects(running, /aborted/);
  const pid = readPid(pidFile);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});

test("non-Linux timeouts kill the whole group immediately and report no background jobs", { skip: !linux }, async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(descriptor);
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const dir = mkdtempSync(join(tmpdir(), "bashqol-nonlinux-"));
  const pidFile = join(dir, "bg.pid");
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const survivors: BackgroundJob[] = [];
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  const started = Date.now();
  await assert.rejects(
    ops.exec(`(while true; do sleep 0.05; done) & echo $! > '${pidFile}'; trap "" INT; sleep 5`, process.cwd(), {
      onData: () => {},
      timeout: 0.2,
    }),
    /timeout:0\.2/,
  );
  assert.ok(Date.now() - started < 1500, "non-Linux timeouts do not wait out the Linux grace period");
  assert.equal(survivors.length, 0);
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});

test("bashqol registers the spawned child with the host detached-child tracker", { skip: !unix }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-tracked-"));
  const pidFile = join(dir, "fg.pid");
  t.after(() => {
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations();
  const running = ops.exec(`echo $$ > '${pidFile}'; sleep 300`, process.cwd(), {
    onData: () => {},
    timeout: 10,
  });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  const tracking = await hostShellTracking();
  tracking.killTrackedDetachedChildren();
  const result = await running;
  assert.equal(result.exitCode, 137);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});

test("bashqol unregisters the child when the command finishes", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-untracked-"));
  const shellPidFile = join(dir, "shell.pid");
  const bgPidFile = join(dir, "bg.pid");
  t.after(() => {
    if (existsSync(shellPidFile)) {
      try { process.kill(-readPid(shellPidFile), "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(bgPidFile)) killQuietly(readPid(bgPidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations();
  const result = await ops.exec(`sleep 300 & echo $! > '${bgPidFile}'; echo $$ > '${shellPidFile}'`, process.cwd(), {
    onData: () => {},
    timeout: 30,
  });
  assert.deepEqual(result, { exitCode: 0 });
  await waitFor(() => existsSync(shellPidFile) && existsSync(bgPidFile));
  const bgPid = readPid(bgPidFile);
  const tracking = await hostShellTracking();
  tracking.killTrackedDetachedChildren();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.doesNotThrow(() => { process.kill(bgPid, 0); }, "an untracked completed command is not killed by host shutdown cleanup");
});

test("background jobs left by a finished command are reported without hanging", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-survivors-"));
  const pidFile = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try {
        process.kill(-job.pgid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  let output = "";
  const started = Date.now();
  const result = await ops.exec(
    `(while true; do echo tick; sleep 0.05; done) & echo $! > '${pidFile}'; echo done`,
    process.cwd(),
    { onData: (data) => { output += data.toString("utf8"); }, timeout: 30 },
  );
  assert.deepEqual(result, { exitCode: 0 });
  assert.ok(Date.now() - started < 3000, "a chatty background job does not hold the command open");
  assert.match(output, /done/);
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  assert.equal(survivors.length, 1);
  assert.ok(survivors[0]!.members.some((member) => member.pid === pid));
  assert.equal(existsSync(`/proc/${pid}`), true, "the background job survives the finished command");
});


test("foreground pipelines are killed as a group while background jobs with default signals survive", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-groups-"));
  const firstPid = join(dir, "first.pid");
  const secondPid = join(dir, "second.pid");
  const bgPid = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try { process.kill(-job.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(bgPid)) killQuietly(readPid(bgPid));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  const started = Date.now();
  await assert.rejects(
    ops.exec(
      `(trap - INT QUIT; sleep 300) & echo $! > '${bgPid}'; trap '' INT; (echo $BASHPID > '${firstPid}'; sleep 300) | (echo $BASHPID > '${secondPid}'; cat)`,
      process.cwd(),
      { onData: () => {}, timeout: 0.25 },
    ),
    /timeout:0\.25/,
  );
  assert.ok(Date.now() - started < 1500, "ignored foreground signals do not delay SIGKILL");
  for (const file of [firstPid, secondPid]) {
    await waitFor(() => existsSync(file) && readFileSync(file, "utf8").trim().length > 0);
    const pid = readPid(file);
    await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
    assert.equal(existsSync(`/proc/${pid}`), false, `foreground pipeline member ${file} was killed`);
  }
  await waitFor(() => existsSync(bgPid) && readFileSync(bgPid, "utf8").trim().length > 0);
  const bgLeader = readPid(bgPid);
  await waitFor(() => survivors.length === 1);
  assert.ok(survivors[0]!.members.some((member) => member.pid === bgLeader));
  assert.doesNotThrow(() => { process.kill(bgLeader, 0); }, "the background job survives");
});


test("a shell that exits inside the output grace before timeout succeeds", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-exit-grace-"));
  const pidFile = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try { process.kill(-job.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  let output = "";
  // Wall-clock target keeps the shell exit independent of spawn/startup latency; it lands 50ms before the
  // 1.5s timeout, so the 100ms output grace is still pending when the timeout would otherwise fire.
  const targetMs = Date.now() + 1450;
  const result = await ops.exec(
    `while [ "$(date +%s%3N)" -lt ${targetMs} ]; do sleep 0.01; done; sleep 300 & echo $! > '${pidFile}'; echo done`,
    process.cwd(),
    { onData: (data) => { output += data.toString("utf8"); }, timeout: 1.5 },
  );
  assert.deepEqual(result, { exitCode: 0 });
  assert.match(output, /done/);
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  assert.ok(survivors.some((job) => job.members.some((member) => member.pid === pid)));
  assert.equal(existsSync(`/proc/${pid}`), true);
});

test("a background job in the shell's own process group is reported as a survivor", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-set-plus-m-"));
  const pidFile = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try { process.kill(-job.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  const result = await ops.exec(
    `set +m; (trap '' HUP; exec sleep 300) & echo $! > '${pidFile}'; sleep 0.05; echo done`,
    process.cwd(),
    { onData: () => {}, timeout: 5 },
  );
  assert.deepEqual(result, { exitCode: 0 });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  assert.ok(survivors.some((job) => job.members.some((member) => member.pid === pid)));
  assert.equal(existsSync(`/proc/${pid}`), true);
});

test("a setsid background job is discovered through the exec marker", { skip: !linux }, async (t) => {
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find((path) => existsSync(path));
  if (!setsid) return t.skip("setsid is not installed");
  const dir = mkdtempSync(join(tmpdir(), "bashqol-setsid-"));
  const pidFile = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try { process.kill(-job.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  const result = await ops.exec(
    `${setsid} /bin/sh -c 'echo $$ > '${pidFile}'; exec /bin/sleep 300' & while [ ! -s '${pidFile}' ]; do /bin/sleep 0.01; done; echo done`,
    process.cwd(),
    { onData: () => {}, timeout: 5 },
  );
  assert.deepEqual(result, { exitCode: 0 });
  const pid = readPid(pidFile);
  assert.ok(survivors.some((job) => job.members.some((member) => member.pid === pid)));
  assert.equal(existsSync(`/proc/${pid}`), true);
});

test("the job-control wrapper does not depend on the command environment PATH", { skip: !linux }, async () => {
  const ops = createBashqolOperations();
  let output = "";
  const result = await ops.exec("/bin/echo path-ok", process.cwd(), {
    onData: (data) => { output += data.toString("utf8"); },
    env: { PATH: "/nonexistent", HOME: process.env.HOME ?? "/tmp", SHELL: "/bin/sh" },
  });
  assert.deepEqual(result, { exitCode: 0 });
  assert.equal(output.trim(), "path-ok");
});

test("a failed job-control probe is not cached across commands", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-probe-cache-"));
  const pidFile = join(dir, "bg.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = readPid(pidFile);
      killQuietly(pid);
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const moduleUrl = `${pathToFileURL(join(process.cwd(), "qol/bash-process.ts")).href}?probe=${Date.now()}-${Math.random()}`;
  const fresh = await import(moduleUrl) as typeof import("./bash-process.ts");
  const ops = fresh.createBashqolOperations({ shellPath: "/bin/bash", onSurvivors: (job) => { survivors.push(job); } });
  const originalPath = process.env.PATH;
  let directResult: { exitCode: number | null };
  try {
    process.env.PATH = "/nonexistent";
    directResult = await ops.exec(`/bin/sleep 300 & echo $! > '${pidFile}'; echo done`, process.cwd(), {
      onData: () => {},
      timeout: 5,
    });
  } finally {
    process.env.PATH = originalPath;
  }
  assert.deepEqual(directResult, { exitCode: 0 });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  assert.ok(survivors.some((job) => job.members.some((member) => member.pid === pid)));
  assert.equal(existsSync(`/proc/${pid}`), true);
  // Restoring PATH must trigger a fresh positive probe: the next command runs inside the job-control script wrapper.
  let parentName = "";
  const parentResult = await ops.exec("/bin/cat /proc/$PPID/comm", process.cwd(), {
    onData: (data) => { parentName += data.toString("utf8"); },
    timeout: 5,
  });
  assert.deepEqual(parentResult, { exitCode: 0 });
  assert.equal(parentName.trim(), "script");
});

test("an early abort before the shell pid handshake does not start the command", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-early-abort-"));
  const pidFile = join(dir, "cmd.pid");
  t.after(() => {
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations();
  const controller = new AbortController();
  const promise = ops.exec(`trap '' HUP; echo $$ > '${pidFile}'; sleep 300`, process.cwd(), {
    onData: () => {},
    signal: controller.signal,
    timeout: 5,
  });
  controller.abort();
  await assert.rejects(promise, /aborted/);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(existsSync(pidFile), false);
});


test("host shutdown kills HUP-immune foreground groups from the inner session", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-host-hup-"));
  const pidFile = join(dir, "fg.pid");
  t.after(() => {
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations();
  const running = ops.exec(`trap '' HUP; echo $$ > '${pidFile}'; sleep 300`, process.cwd(), {
    onData: () => {},
    timeout: 10,
  });
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const pid = readPid(pidFile);
  await new Promise((resolve) => { setTimeout(resolve, 80); });
  const tracking = await hostShellTracking();
  tracking.killTrackedDetachedChildren();
  const result = await running;
  assert.equal(result.exitCode, 137);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});

test("aborting kills the whole session including HUP-immune background jobs", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bashqol-abort-session-"));
  const fgFile = join(dir, "fg.pid");
  const bgFile = join(dir, "bg.pid");
  t.after(() => {
    for (const file of [fgFile, bgFile]) if (existsSync(file)) killQuietly(readPid(file));
    rmSync(dir, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const ops = createBashqolOperations();
  const running = ops.exec(
    `trap '' HUP; (trap '' HUP INT TERM; exec sleep 300) & echo $! > '${bgFile}'; echo $$ > '${fgFile}'; wait`,
    process.cwd(),
    { onData: () => {}, signal: controller.signal, timeout: 30 },
  );
  await waitFor(() =>
    existsSync(fgFile) && readFileSync(fgFile, "utf8").trim().length > 0
    && existsSync(bgFile) && readFileSync(bgFile, "utf8").trim().length > 0);
  const fgPid = readPid(fgFile);
  const bgPid = readPid(bgFile);
  controller.abort();
  await assert.rejects(running, /aborted/);
  for (const pid of [fgPid, bgPid]) {
    await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
    assert.equal(existsSync(`/proc/${pid}`), false);
  }
});

test("the jobs command strips terminal controls and bidi overrides from commands and invalid pids", async () => {
  let registered: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const pi = {
    registerCommand(name: string, definition: Parameters<ExtensionAPI["registerCommand"]>[1]) {
      assert.equal(name, "jobs");
      registered = definition;
    },
  } as unknown as ExtensionAPI;
  const jobs: BackgroundJobs = {
    add() {},
    list: () => [{
      pgid: 42,
      command: "default",
      members: [
        { pid: 42, startTime: "1", command: "sleep\x1b[31m 300\u202e\x07" },
        { pid: 43, startTime: "2", command: "tail\x1b]0;title\x07 -f log\u2066" },
      ],
    }],
    killAll: () => 0,
    kill: () => undefined,
  };
  registerJobsCommand(pi, jobs);
  assert.ok(registered);
  const notifications: string[] = [];
  const ctx = { ui: { notify: (message: string) => { notifications.push(message); } } };
  const hasControl = (text: string) => [...text].some((char) => {
    const code = char.codePointAt(0)!;
    return (code < 0x20 && code !== 0x0a) || code === 0x7f || (code >= 0x80 && code <= 0x9f)
      || (code >= 0x202a && code <= 0x202e) || code === 0x2028 || code === 0x2029
      || (code >= 0x2066 && code <= 0x2069) || (code >= 0xfff9 && code <= 0xfffb);
  });

  await registered.handler("", ctx as never);
  assert.equal(notifications.at(-1), "2 background processes:\n  42 sleep 300\n  43 tail -f log");
  assert.equal(hasControl(notifications.at(-1)!), false);

  await registered.handler("kill bad\x1b[31m\u202e-pid\x07", ctx as never);
  assert.equal(notifications.at(-1), "invalid pid: bad-pid");
  assert.equal(hasControl(notifications.at(-1)!), false);
});

test("a setsid env -i background daemon is retained from descendants and reported as a survivor", { skip: !linux }, async (t) => {
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find((path) => existsSync(path));
  const envPath = ["/usr/bin/env", "/bin/env"].find((path) => existsSync(path));
  if (!setsid || !envPath) return t.skip("setsid or env is not installed");
  const dir = mkdtempSync(join(tmpdir(), "bashqol-setsid-env-"));
  const pidFile = join(dir, "daemon.pid");
  const survivors: BackgroundJob[] = [];
  t.after(() => {
    for (const job of survivors) {
      try { process.kill(-job.pgid, "SIGKILL"); } catch { /* already gone */ }
    }
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = createBashqolOperations({ onSurvivors: (job) => { survivors.push(job); } });
  const result = await ops.exec(
    `set +m; ${setsid} ${envPath} -i /bin/sh -c 'echo $$ > '${pidFile}'; exec /bin/sleep 300' & while [ ! -s '${pidFile}' ]; do /bin/sleep 0.01; done; /bin/sleep 0.1; echo done`,
    process.cwd(),
    { onData: () => {}, timeout: 5 },
  );
  assert.deepEqual(result, { exitCode: 0 });
  const pid = readPid(pidFile);
  assert.ok(survivors.some((job) => job.members.some((member) => member.pid === pid)));
  assert.equal(existsSync(`/proc/${pid}`), true);
});

test("aborting kills a setsid env -i background daemon retained from descendants", { skip: !linux }, async (t) => {
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find((path) => existsSync(path));
  const envPath = ["/usr/bin/env", "/bin/env"].find((path) => existsSync(path));
  if (!setsid || !envPath) return t.skip("setsid or env is not installed");
  const dir = mkdtempSync(join(tmpdir(), "bashqol-setsid-env-abort-"));
  const pidFile = join(dir, "daemon.pid");
  t.after(() => {
    if (existsSync(pidFile)) killQuietly(readPid(pidFile));
    rmSync(dir, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const ops = createBashqolOperations();
  const running = ops.exec(
    `set +m; ${setsid} ${envPath} -i /bin/sh -c 'echo $$ > '${pidFile}'; exec /bin/sleep 300' & while [ ! -s '${pidFile}' ]; do /bin/sleep 0.01; done; /bin/sleep 0.1; wait`,
    process.cwd(),
    { onData: () => {}, signal: controller.signal, timeout: 30 },
  );
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  controller.abort();
  await assert.rejects(running, /aborted/);
  const pid = readPid(pidFile);
  await waitFor(() => !existsSync(`/proc/${pid}`), 3000);
  assert.equal(existsSync(`/proc/${pid}`), false);
});
