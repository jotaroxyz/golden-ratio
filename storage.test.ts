import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createPresenceLock, withFileLock } from "./storage.ts";

const tempDirs: string[] = [];
after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tmp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-test-"));
  tempDirs.push(dir);
  return dir;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ageFile = async (path: string, ageMs: number): Promise<void> => {
  const time = new Date(Date.now() - ageMs);
  await utimes(path, time, time);
};

test("presence lock self-heals corrupt, empty, and dead-owner lock files", async () => {
  const lockPath = join(await tmp(), "presence.pid");
  for (const content of ["", "  \n", "not-a-pid", "999999", "0"]) {
    await writeFile(lockPath, content);
    const lock = createPresenceLock(() => lockPath, process.pid);
    assert.equal(lock.claim(), true, `claim should recover from ${JSON.stringify(content)}`);
    assert.equal((await readFile(lockPath, "utf8")).trim(), String(process.pid));
    lock.release();
    await assert.rejects(stat(lockPath), { code: "ENOENT" });
  }
});

test("presence lock releases only when it still owns the file", async () => {
  const lockPath = join(await tmp(), "presence.pid");
  const lock = createPresenceLock(() => lockPath, process.pid);
  assert.equal(lock.claim(), true);
  await writeFile(lockPath, "999999");
  lock.release();
  assert.equal((await readFile(lockPath, "utf8")).trim(), "999999");
});

test("withFileLock recovers a stale lock and removes it after the critical section", async () => {
  const root = await tmp();
  const lockPath = join(root, "config.json.lock");
  await writeFile(lockPath, `${process.pid}:stale`);
  await ageFile(lockPath, 60_000);

  let ran = false;
  await withFileLock(lockPath, async () => {
    ran = true;
  });
  assert.equal(ran, true);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("withFileLock recovers a freshly dead holder's lock without waiting for the stale timeout", async () => {
  const lockPath = join(await tmp(), "dead.lock");
  await writeFile(lockPath, "999999:fresh");

  const started = Date.now();
  await withFileLock(lockPath, async () => {});
  assert.ok(Date.now() - started < 1_000);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("concurrent stale-lock reclamation serializes read-merge-write updates", async () => {
  const root = await tmp();
  const lockPath = join(root, "config.json.lock");
  const statePath = join(root, "state.json");
  await writeFile(lockPath, `${process.pid}:stale`);
  await ageFile(lockPath, 60_000);
  await writeFile(statePath, "0");

  let active = 0;
  let maxActive = 0;
  const bump = () => withFileLock(lockPath, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const value = Number(await readFile(statePath, "utf8"));
    await sleep(20);
    await writeFile(statePath, String(value + 1));
    active -= 1;
  });

  await Promise.all([bump(), bump(), bump(), bump()]);
  assert.equal(maxActive, 1);
  assert.equal(await readFile(statePath, "utf8"), "4");
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("release after a stale takeover leaves the new holder's lock intact", async () => {
  const lockPath = join(await tmp(), "takeover.lock");

  let signalAAcquired!: () => void;
  const aAcquired = new Promise<void>((resolve) => { signalAAcquired = resolve; });
  let releaseA!: () => void;
  const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
  let signalBAcquired!: () => void;
  const bAcquired = new Promise<void>((resolve) => { signalBAcquired = resolve; });
  let releaseB!: () => void;
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });

  const a = withFileLock(lockPath, async () => {
    signalAAcquired();
    await aGate;
  });
  await aAcquired;
  const aToken = await readFile(lockPath, "utf8");
  await ageFile(lockPath, 60_000);

  const b = withFileLock(lockPath, async () => {
    signalBAcquired();
    await bGate;
  });
  await bAcquired;
  const bToken = await readFile(lockPath, "utf8");
  assert.notEqual(bToken, aToken);

  releaseA();
  await a;
  assert.equal(await readFile(lockPath, "utf8"), bToken);

  releaseB();
  await b;
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});
