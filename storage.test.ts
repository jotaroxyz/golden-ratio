import assert from "node:assert/strict";
import type { FSWatcher } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import promises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { lockToken, ownsLock, releaseLockAsync, tryAcquireLock } from "./lock.ts";
import {
  JsonDirectory, JsonValidationError, readCachedJsonFile, readCachedJsonFileSync, readJsonFile,
  withFileLock, writeJsonFile, writeJsonFileSync,
} from "./storage.ts";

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
  await writeFile(lockPath, lockToken(999_999));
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
  await writeFile(lockPath, lockToken(999_999));

  const started = Date.now();
  await withFileLock(lockPath, async () => {});
  assert.ok(Date.now() - started < 1_000);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("concurrent stale-lock reclamation serializes read-merge-write updates", async () => {
  const root = await tmp();
  const lockPath = join(root, "config.json.lock");
  const statePath = join(root, "state.json");
  await writeFile(lockPath, lockToken(999_999));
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
  await writeFile(lockPath, lockToken(999_999));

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

const eio = (): NodeJS.ErrnoException => Object.assign(new Error("simulated I/O error"), { code: "EIO" });

test("authoritative JSON reads distinguish absence, malformed JSON, and schema-invalid values", async () => {
  const root = await tmp();
  const missing = join(root, "missing.json");
  const malformed = join(root, "malformed.json");
  await writeFile(malformed, "{");

  assert.equal(await readJsonFile(missing, stringRecord), undefined);
  assert.equal(await readCachedJsonFile(missing, stringRecord), undefined);
  assert.equal(readCachedJsonFileSync(missing, stringRecord), undefined);
  await assert.rejects(readJsonFile(malformed, stringRecord), SyntaxError);
  assert.equal(await readCachedJsonFile(malformed, stringRecord), undefined);

  const wrongShape = join(root, "wrong.json");
  await writeFile(wrongShape, JSON.stringify({ value: 1 }));
  await assert.rejects(readJsonFile(wrongShape, stringRecord), JsonValidationError);
  assert.equal(await readCachedJsonFile(wrongShape, stringRecord), undefined);
  assert.equal(readCachedJsonFileSync(wrongShape, stringRecord), undefined);
});

test("writeJsonFile rejects values JSON cannot represent instead of writing invalid JSON", async () => {
  const root = await tmp();
  const path = join(root, "out.json");
  await assert.rejects(writeJsonFile(path, undefined), TypeError);
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.throws(() => writeJsonFileSync(path, undefined), TypeError);
  await assert.rejects(stat(path), { code: "ENOENT" });
  await writeJsonFile(path, { value: "ok" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { value: "ok" });
});

test("atomic JSON writes recover when the destination directory disappears or rename races with ENOENT", async (t) => {
  const root = await tmp();
  const nested = join(root, "nested");
  const path = join(nested, "out.json");
  const renameMock = t.mock.method(promises, "rename");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  renameMock.mock.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })));
  await writeJsonFile(path, { value: "retried" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { value: "retried" });

  await rm(nested, { recursive: true, force: true });
  await writeJsonFile(path, { value: "recreated" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { value: "recreated" });
});

test("JsonDirectory retries a failed directory listing without dropping cached entries", async (t) => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  for (const name of ["a.json", "b.json"]) await writeFile(join(dir, name), JSON.stringify({ value: name }));
  const readdir = t.mock.method(promises, "readdir");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  readdir.mock.mockImplementationOnce((): Promise<never> => Promise.reject(eio()));
  const directory = new JsonDirectory(dir);
  const failed = await directory.all();
  assert.equal(failed.size, 0, "a failed initial listing is not treated as a completed empty scan");
  const discovered = await directory.all();
  assert.deepEqual([...discovered.keys()].sort(), ["a.json", "b.json"]);

  await writeFile(join(dir, "c.json"), JSON.stringify({ value: "c.json" }));
  readdir.mock.mockImplementationOnce((): Promise<never> => Promise.reject(eio()));
  const retained = await directory.all();
  assert.deepEqual([...retained.keys()].sort(), ["a.json", "b.json"], "a failed rescan does not delete cached entries");
  const reconciled = await directory.all();
  assert.deepEqual([...reconciled.keys()].sort(), ["a.json", "b.json", "c.json"]);
  directory.close();
});

test("transient read and stat failures retain the prior value and retry instead of caching a miss", async (t) => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  const file = join(dir, "a.json");
  await writeFile(file, JSON.stringify({ value: "A" }));
  const originalStat = promises.stat;
  const readFileMock = t.mock.method(promises, "readFile");
  const statMock = t.mock.method(promises, "stat");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const directory = new JsonDirectory(dir);
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "A" });

  await writeFile(file, JSON.stringify({ value: "A2" }));
  readFileMock.mock.mockImplementationOnce(() => Promise.reject(eio()));
  const failedRead = await directory.all();
  assert.deepEqual(failedRead.get("a.json")?.value, { value: "A" }, "a read error keeps the prior cached value");
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "A2" }, "the failed name retries on the next read");

  await writeFile(file, JSON.stringify({ value: "A3" }));
  let failedStat = false;
  statMock.mock.mockImplementation((async (path: Parameters<typeof promises.stat>[0], ...args: any[]) => {
    if (!failedStat && String(path) === file) {
      failedStat = true;
      throw eio();
    }
    return originalStat(path, ...args);
  }) as unknown as typeof promises.stat);
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "A2" }, "a stat error does not evict a live entry");
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "A3" });
  directory.close();
});

test("remember verifies disk instead of trusting a caller value or caching a phantom", async () => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "ON_DISK" }));
  const directory = new JsonDirectory(dir);

  await directory.remember("a.json", { value: "REMEMBERED_LIE" });
  assert.deepEqual(await directory.get("a.json"), { value: "ON_DISK" });
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "ON_DISK" });

  await directory.remember("ghost.json", { value: "GHOST" });
  assert.equal(await directory.get("ghost.json"), undefined);
  assert.equal((await directory.all()).has("ghost.json"), false);
  directory.close();
});

test("watchless fallback revalidates in-place modifications and get does not consume directory reconciliation", async () => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "V1" }));
  const directory = new JsonDirectory(dir);
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "V1" });

  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "V2-in-place" }));
  assert.deepEqual(await directory.get("a.json"), { value: "V2-in-place" }, "in-place changes are visible without a watcher");
  await writeFile(join(dir, "b.json"), JSON.stringify({ value: "B" }));
  assert.deepEqual([...(await directory.all()).keys()].sort(), ["a.json", "b.json"]);
  directory.close();
});

test("close prevents an in-flight load from repopulating the cleared cache", async (t) => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "A" }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const originalRead = promises.readFile;
  const readFileMock = t.mock.method(promises, "readFile");
  readFileMock.mock.mockImplementationOnce((async (...args: Parameters<typeof promises.readFile>) => {
    const result = await originalRead(...args);
    await gate;
    return result;
  }) as unknown as typeof promises.readFile);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const directory = new JsonDirectory(dir);
  const pending = directory.all();
  await new Promise((resolve) => setTimeout(resolve, 20));
  directory.close();
  release();
  assert.equal((await pending).size, 0);
  assert.equal((await directory.all()).size, 0);
});


test("withFileLock retries a transient release failure after run throws and preserves the run error", async (t) => {
  const root = await tmp();
  const lockPath = join(root, "release-transient.lock");
  const runError = new Error("critical section failed");
  let failed = false;
  const originalUnlink = promises.unlink;
  const unlinkMock = t.mock.method(promises, "unlink");
  unlinkMock.mock.mockImplementation((async (path: Parameters<typeof promises.unlink>[0]) => {
    if (!failed && String(path).endsWith(".claim")) {
      failed = true;
      throw Object.assign(new Error("simulated release failure"), { code: "EACCES" });
    }
    return originalUnlink(path);
  }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(
    withFileLock(lockPath, async () => { throw runError; }),
    (error: unknown) => error === runError,
  );
  assert.equal(failed, true, "release was attempted and retried");
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("withFileLock surfaces run and persistent release failures as an AggregateError", async (t) => {
  const root = await tmp();
  const lockPath = join(root, "release-persistent.lock");
  const runError = new Error("critical section failed");
  let token = "";
  let releaseError: NodeJS.ErrnoException | undefined;
  const originalUnlink = promises.unlink;
  const unlinkMock = t.mock.method(promises, "unlink");
  unlinkMock.mock.mockImplementation((async (path: Parameters<typeof promises.unlink>[0]) => {
    if (String(path).endsWith(".claim")) {
      releaseError ??= Object.assign(new Error("simulated persistent release failure"), { code: "EACCES" });
      throw releaseError;
    }
    return originalUnlink(path);
  }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const failure = await withFileLock(lockPath, async () => {
    token = await readFile(lockPath, "utf8");
    throw runError;
  }).then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof AggregateError);
  assert.equal(failure.errors.length, 2);
  assert.equal(failure.errors[0], runError);
  assert.equal(failure.errors[1], releaseError);
  assert.equal(ownsLock(lockPath, token), true, "ownership remains after a persistent release failure");
  assert.equal(await readFile(lockPath, "utf8"), token);

  t.mock.restoreAll();
  syncBuiltinESMExports();
  await releaseLockAsync(lockPath, token);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("concurrent withFileLock waiters all recover from a transient ENOENT", async (t) => {
  const root = await tmp();
  const lockPath = join(root, "enoent-race.lock");
  await withFileLock(lockPath, async () => {});
  const waiters = 4;
  let arrived = 0;
  let inject = true;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const originalRename = promises.rename;
  const renameMock = t.mock.method(promises, "rename");
  renameMock.mock.mockImplementation((async (...args: Parameters<typeof promises.rename>) => {
    if (inject) {
      arrived += 1;
      if (arrived === waiters) {
        inject = false;
        releaseGate();
      }
      await gate;
      throw Object.assign(new Error("simulated missing lock directory"), { code: "ENOENT" });
    }
    return originalRename(...args);
  }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  let count = 0;
  await Promise.all(Array.from({ length: waiters }, () =>
    withFileLock(lockPath, async () => { count += 1; })));
  assert.equal(count, waiters);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("JsonDirectory detects a replaced watched directory and restarts its watcher", async () => {
  const root = await tmp();
  const dir = join(root, "records");
  const moved = join(root, "records-moved");
  await mkdir(dir);
  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "OLD" }));
  const directory = new JsonDirectory(dir);
  await directory.start();
  assert.deepEqual(await directory.get("a.json"), { value: "OLD" });

  await rename(dir, moved);
  await mkdir(dir);
  await writeFile(join(dir, "a.json"), JSON.stringify({ value: "NEW" }));
  await writeFile(join(dir, "b.json"), JSON.stringify({ value: "B" }));

  assert.deepEqual(await directory.get("a.json"), { value: "NEW" });
  assert.deepEqual([...(await directory.all()).keys()].sort(), ["a.json", "b.json"]);
  assert.ok((directory as unknown as { watcher?: FSWatcher }).watcher, "watcher reattached to the replacement directory");
  directory.close();
});

test("JsonDirectory reconciles dirDirty after watcher error or close and reattach", async () => {
  const root = await tmp();
  const dir = join(root, "records");
  await mkdir(dir);
  const file = join(dir, "a.json");
  await writeFile(file, JSON.stringify({ value: "V1" }));
  const directory = new JsonDirectory(dir);
  await directory.start();
  assert.deepEqual((await directory.all()).get("a.json")?.value, { value: "V1" });

  const firstWatcher = (directory as unknown as { watcher?: FSWatcher }).watcher;
  assert.ok(firstWatcher);
  firstWatcher.emit("error", new Error("simulated watcher error"));
  assert.equal((directory as unknown as { watcher?: FSWatcher }).watcher, undefined);
  await writeFile(file, JSON.stringify({ value: "V2" }));
  await directory.start();
  assert.deepEqual(await directory.get("a.json"), { value: "V2" });

  const secondWatcher = (directory as unknown as { watcher?: FSWatcher }).watcher;
  assert.ok(secondWatcher);
  secondWatcher.emit("close");
  assert.equal((directory as unknown as { watcher?: FSWatcher }).watcher, undefined);
  await writeFile(file, JSON.stringify({ value: "V3" }));
  await directory.start();
  assert.deepEqual(await directory.get("a.json"), { value: "V3" });
  directory.close();
});
