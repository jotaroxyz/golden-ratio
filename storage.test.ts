import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { lockToken, tryAcquireLock } from "./lock.ts";
import { readCachedJsonFile, readJsonFile, withFileLock } from "./storage.ts";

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

test("withFileLock recovers a dead-owner lock and removes it after the critical section", async () => {
  const root = await tmp();
  const lockPath = join(root, "config.json.lock");
  await writeFile(lockPath, "999999:stale");
  await ageFile(lockPath, 60_000);

  let ran = false;
  await withFileLock(lockPath, async () => {
    ran = true;
  });
  assert.equal(ran, true);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("a live owner's aged lock is never displaced and a rival acquisition fails", async () => {
  const lockPath = join(await tmp(), "live.lock");
  const token = lockToken();
  assert.equal(tryAcquireLock(lockPath, token), true);
  await ageFile(lockPath, 60_000);
  assert.equal(tryAcquireLock(lockPath, lockToken()), false);
  assert.equal(await readFile(lockPath, "utf8"), token);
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
  await writeFile(lockPath, "999999:stale");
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
  await writeFile(lockPath, "999999:crashed");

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

const stringRecord = (value: unknown): value is { value: string } =>
  typeof value === "object" && value !== null && typeof (value as { value?: unknown }).value === "string";

test("authoritative JSON reads reject malformed files while cache reads treat them as misses", async () => {
  const root = await tmp();
  const missing = join(root, "missing.json");
  const malformed = join(root, "malformed.json");
  await writeFile(malformed, "{");

  assert.equal(await readJsonFile(missing, stringRecord), undefined);
  assert.equal(await readCachedJsonFile(missing, stringRecord), undefined);
  await assert.rejects(readJsonFile(malformed, stringRecord), SyntaxError);
  assert.equal(await readCachedJsonFile(malformed, stringRecord), undefined);

  const wrongShape = join(root, "wrong.json");
  await writeFile(wrongShape, JSON.stringify({ value: 1 }));
  assert.equal(await readJsonFile(wrongShape, stringRecord), undefined);
  assert.equal(await readCachedJsonFile(wrongShape, stringRecord), undefined);
});
