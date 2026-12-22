import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBackgroundJobs, readProcessStat, registerJobsCommand, type BackgroundJobs } from "./bash-process.ts";

const linux = process.platform === "linux";

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

async function startSleep(t: TestContext) {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  child.unref();
  const pid = child.pid;
  assert.ok(pid);
  t.after(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
  await waitFor(() => readProcessStat(pid) !== undefined);
  const stat = readProcessStat(pid);
  assert.ok(stat);
  return { pid, pgid: pid, startTime: stat.startTime };
}

test("tracks a process group and kills its verified members", { skip: !linux }, async (t) => {
  const registry = createBackgroundJobs();
  const job = await startSleep(t);
  registry.add({
    pgid: job.pgid,
    command: "sleep 300",
    members: [{ pid: job.pid, startTime: job.startTime, command: "sleep 300" }],
  });
  const listed = registry.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.members[0]!.pid, job.pid);
  assert.equal(registry.kill(job.pid), 1);
  await waitFor(() => {
    const stat = readProcessStat(job.pid);
    return stat === undefined || stat.state === "Z";
  });
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.kill(job.pid), undefined);
});

test("killAll kills every tracked group and clears the registry", { skip: !linux }, async (t) => {
  const registry = createBackgroundJobs();
  const first = await startSleep(t);
  const second = await startSleep(t);
  for (const job of [first, second]) {
    registry.add({
      pgid: job.pgid,
      command: "sleep 300",
      members: [{ pid: job.pid, startTime: job.startTime, command: "sleep 300" }],
    });
  }
  assert.equal(registry.list().length, 2);
  assert.equal(registry.killAll(), 2);
  assert.deepEqual(registry.list(), []);
  await waitFor(() => [first, second].every((job) => {
    const stat = readProcessStat(job.pid);
    return stat === undefined || stat.state === "Z";
  }));
});

test("stale start times and process groups never kill a reused pid", { skip: !linux }, async (t) => {
  const registry = createBackgroundJobs();
  const job = await startSleep(t);
  registry.add({
    pgid: job.pgid,
    command: "sleep 300",
    members: [{ pid: job.pid, startTime: `${job.startTime}0`, command: "sleep 300" }],
  });
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.kill(job.pid), undefined);

  registry.add({
    pgid: 0,
    command: "sleep 300",
    members: [{ pid: job.pid, startTime: job.startTime, command: "sleep 300" }],
  });
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.kill(job.pid), undefined);
  const stat = readProcessStat(job.pid);
  assert.ok(stat !== undefined && stat.state !== "Z", "the verified process was left alive");
});

test("dead processes are pruned from the registry", { skip: !linux }, async () => {
  const registry = createBackgroundJobs();
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  child.unref();
  const pid = child.pid;
  assert.ok(pid);
  await waitFor(() => readProcessStat(pid) !== undefined);
  const stat = readProcessStat(pid);
  assert.ok(stat);
  registry.add({
    pgid: pid,
    command: "sleep 300",
    members: [{ pid, startTime: stat.startTime, command: "sleep 300" }],
  });
  assert.equal(registry.list().length, 1);
  process.kill(-pid, "SIGKILL");
  await waitFor(() => {
    const current = readProcessStat(pid);
    return current === undefined || current.state === "Z";
  });
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.kill(pid), undefined);
});

function commandFixture(jobs: BackgroundJobs) {
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const pi = {
    registerCommand(name: string, definition: Parameters<ExtensionAPI["registerCommand"]>[1]) {
      assert.equal(name, "jobs");
      command = definition;
    },
  } as unknown as ExtensionAPI;
  registerJobsCommand(pi, jobs);
  const registered = command;
  assert.ok(registered);
  const notifications: { message: string; type?: string }[] = [];
  const ctx = { ui: { notify: (message: string, type?: string) => { notifications.push({ message, type }); } } };
  return async (args: string) => {
    await registered.handler(args, ctx as never);
    return notifications.at(-1);
  };
}

function fakeJobs(overrides: Partial<BackgroundJobs> = {}): BackgroundJobs {
  return {
    add() {},
    list() { return []; },
    killAll() { return 0; },
    kill() { return undefined; },
    ...overrides,
  };
}

test("the jobs command lists, kills, and reports bad arguments", async () => {
  const list = commandFixture(fakeJobs());
  assert.deepEqual(await list(""), { message: "no background jobs", type: "info" });
  assert.deepEqual(await list("kill"), { message: "no background jobs", type: "info" });
  assert.deepEqual(await list("nonsense"), { message: "usage: /jobs [kill [pid]]", type: "warning" });
  assert.deepEqual(await list("kill not-a-pid"), { message: "invalid pid: not-a-pid", type: "warning" });
  assert.deepEqual(await list("kill 42"), { message: "no background job with pid 42", type: "warning" });

  const withJobs = commandFixture(fakeJobs({
    list: () => [{
      pgid: 42,
      command: "sleep 300",
      members: [
        { pid: 42, startTime: "1", command: "sleep 300" },
        { pid: 43, startTime: "2", command: "tail -f log" },
      ],
    }],
    killAll: () => 2,
    kill: (pid) => (pid === 42 ? 2 : undefined),
  }));
  assert.deepEqual(await withJobs(""), {
    message: "2 background processes:\n  42 sleep 300\n  43 tail -f log",
    type: "info",
  });
  assert.deepEqual(await withJobs("kill"), { message: "killed 2 background processes", type: "info" });
  assert.deepEqual(await withJobs("kill 42"), { message: "killed background job 42 (2 processes)", type: "info" });
});


test("jobs retain live descendants after the leader exits and kill the whole group", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-descendant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const childFile = join(dir, "child.pid");
  const child = spawn("bash", ["-c", `sleep 300 & echo $! > '${childFile}'; exec sleep 301`], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const leader = child.pid;
  assert.ok(leader);
  t.after(() => {
    try { process.kill(-leader, "SIGKILL"); } catch { /* already gone */ }
  });
  await waitFor(() => existsSync(childFile) && readFileSync(childFile, "utf8").trim().length > 0);
  const descendant = Number(readFileSync(childFile, "utf8").trim());
  assert.ok(Number.isSafeInteger(descendant) && descendant > 0);
  const leaderStat = readProcessStat(leader);
  assert.ok(leaderStat);
  const registry = createBackgroundJobs();
  registry.add({
    pgid: leader,
    command: "sleep",
    members: [{ pid: leader, startTime: leaderStat.startTime, command: "sleep 301" }],
  });
  process.kill(leader, "SIGKILL");
  await waitFor(() => {
    const stat = readProcessStat(leader);
    return stat === undefined || stat.state === "Z";
  });
  const listed = registry.list();
  assert.equal(listed.length, 1);
  assert.ok(listed[0]!.members.some((member) => member.pid === descendant));
  assert.ok(!listed[0]!.members.some((member) => member.pid === leader));
  assert.equal(registry.kill(descendant), 1);
  await waitFor(() => {
    const stat = readProcessStat(descendant);
    return stat === undefined || stat.state === "Z";
  });
  assert.deepEqual(registry.list(), []);
});


test("live descendants prune a recycled non-leader member without dropping the job", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-recycled-member-"));
  const childFile = join(dir, "child.pid");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn("bash", ["-c", `sleep 300 & echo $! > '${childFile}'; exec sleep 301`], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const leader = child.pid;
  assert.ok(leader);
  t.after(() => {
    try { process.kill(-leader, "SIGKILL"); } catch { /* already gone */ }
  });
  await waitFor(() => existsSync(childFile) && readFileSync(childFile, "utf8").trim().length > 0);
  const descendant = Number(readFileSync(childFile, "utf8").trim());
  const leaderStat = readProcessStat(leader);
  const descendantStat = readProcessStat(descendant);
  assert.ok(leaderStat);
  assert.ok(descendantStat);
  const registry = createBackgroundJobs();
  registry.add({
    pgid: leader,
    command: "sleep",
    members: [
      { pid: leader, startTime: leaderStat.startTime, command: "sleep 301" },
      { pid: descendant, startTime: `${descendantStat.startTime}-stale`, command: "sleep 300" },
    ],
  });
  const listed = registry.list();
  assert.equal(listed.length, 1);
  assert.ok(listed[0]!.members.some((member) => member.pid === leader && member.startTime === leaderStat.startTime));
  assert.ok(listed[0]!.members.some((member) => member.pid === descendant && member.startTime === descendantStat.startTime));
  assert.equal(registry.kill(descendant), 2);
  await waitFor(() => {
    const stats = [leader, descendant].map((pid) => readProcessStat(pid));
    return stats.every((stat) => stat === undefined || stat.state === "Z");
  });
  assert.deepEqual(registry.list(), []);
});
