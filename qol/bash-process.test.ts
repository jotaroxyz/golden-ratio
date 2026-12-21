import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { createBashqolOperations, type BackgroundJob } from "./bash-process.ts";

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
