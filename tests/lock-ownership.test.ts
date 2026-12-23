import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import promises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { processIdentity, processState } from "../fs.ts";
import {
  inspectLock, lockToken, ownsLock, reclaimStaleLock, releaseLock, releaseLockAsync, tryAcquireLock,
  tryAcquireLockAsync,
} from "../lock.ts";

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

const tmp = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lock-ownership-"));
  roots.push(root);
  return root;
};

const runWorker = (script: string, env: Record<string, string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    const errors: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`worker failed (${code ?? signal}): ${errors.join("")}`));
    });
  });

test("cross-process lock serializes read-modify-write updates", { timeout: 20000 }, async () => {
  const root = await tmp();
  const lockPath = join(root, "state.lock");
  const statePath = join(root, "state.json");
  await writeFile(statePath, "0");
  const lockUrl = new URL("../lock.ts", import.meta.url).href;
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { lockToken, tryAcquireLock, releaseLock } from ${JSON.stringify(lockUrl)};
    const lockPath = process.env.LOCK_PATH;
    const statePath = process.env.STATE_PATH;
    const token = lockToken();
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    for (let round = 0; round < Number(process.env.ROUNDS); round++) {
      while (!tryAcquireLock(lockPath, token)) {
        if (Date.now() > deadline) throw new Error("lock timeout");
        Atomics.wait(wait, 0, 0, 1);
      }
      try {
        const value = Number(readFileSync(statePath, "utf8"));
        Atomics.wait(wait, 0, 0, 2);
        writeFileSync(statePath, String(value + 1));
      } finally {
        releaseLock(lockPath, token);
      }
    }
  `;
  await Promise.all(Array.from({ length: 3 }, () =>
    runWorker(script, { LOCK_PATH: lockPath, STATE_PATH: statePath, ROUNDS: "8" })));
  assert.equal(await readFile(statePath, "utf8"), String(3 * 8));
  assert.deepEqual(await readdir(root), ["state.json"]);
});

test("stale, corrupt, and reused-PID locks are reclaimed", async () => {
  const root = await tmp();
  const lockPath = join(root, "stale.lock");

  await writeFile(lockPath, lockToken(999_999));
  assert.equal(inspectLock(lockPath)?.stale, true);
  const deadReplacement = lockToken();
  assert.equal(tryAcquireLock(lockPath, deadReplacement), true);
  assert.equal(await readFile(lockPath, "utf8"), deadReplacement);
  releaseLock(lockPath, deadReplacement);

  await writeFile(lockPath, String(process.pid));
  assert.equal(inspectLock(lockPath)?.stale, true);
  await writeFile(lockPath, `${process.pid}:legacy`);
  assert.equal(inspectLock(lockPath)?.stale, true, "PID-only legacy tokens are not proof of a live owner");
  assert.equal(tryAcquireLock(lockPath, lockToken()), true);
  await unlink(lockPath);

  if (processIdentity().split(":").at(-1) !== "-") {
    const reusedPid = lockToken().split(":");
    reusedPid[reusedPid.length - 1] = "0";
    await writeFile(lockPath, reusedPid.join(":"));
    assert.equal(inspectLock(lockPath)?.stale, true);
    const reuseReplacement = lockToken();
    assert.equal(tryAcquireLock(lockPath, reuseReplacement), true);
    assert.equal(await readFile(lockPath, "utf8"), reuseReplacement);
    releaseLock(lockPath, reuseReplacement);
    await assert.rejects(stat(lockPath), { code: "ENOENT" });
  } else {
    await writeFile(lockPath, lockToken(999_999));
    assert.equal(inspectLock(lockPath)?.stale, true);
  }
});

test("a live lock in another PID namespace is never stolen", async () => {
  const root = await tmp();
  const lockPath = join(root, "foreign.lock");
  const parts = lockToken().split(":");
  parts[4] = "foreign-namespace";
  const foreign = parts.join(":");
  await writeFile(lockPath, foreign);

  assert.equal(inspectLock(lockPath)?.stale, false);
  assert.equal(tryAcquireLock(lockPath, lockToken()), false);
  assert.equal(await readFile(lockPath, "utf8"), foreign);
  assert.deepEqual(await readdir(root), ["foreign.lock"]);
});

test("a token from another host is unverifiable even when its PID is absent locally", async () => {
  const root = await tmp();
  const lockPath = join(root, "foreign-host.lock");
  const parts = lockToken(999_999).split(":");
  parts[2] = "foreign-host";
  const foreign = parts.join(":");
  await writeFile(lockPath, foreign);
  assert.equal(inspectLock(lockPath)?.stale, false);
  assert.equal(tryAcquireLock(lockPath, lockToken()), false);
  assert.equal(await readFile(lockPath, "utf8"), foreign);
});

test("dead owners from a prior boot or expired foreign namespace are reclaimed", async () => {
  const root = await tmp();
  const lockPath = join(root, "rebooted.lock");
  const rebooted = lockToken().split(":");
  rebooted[3] = "previous-boot";
  await writeFile(lockPath, rebooted.join(":"));
  assert.equal(inspectLock(lockPath)?.stale, true, "same host with a different boot id is provably dead");
  const rebootReplacement = lockToken();
  assert.equal(tryAcquireLock(lockPath, rebootReplacement), true);
  assert.equal(await readFile(lockPath, "utf8"), rebootReplacement);
  releaseLock(lockPath, rebootReplacement);

  const foreignParts = lockToken(999_999).split(":");
  foreignParts[4] = "dead-namespace";
  await writeFile(lockPath, foreignParts.join(":"));
  await utimes(lockPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.equal(inspectLock(lockPath)?.stale, true, "unverifiable foreign identities expire with the lease");
  const foreignReplacement = lockToken();
  assert.equal(tryAcquireLock(lockPath, foreignReplacement), true);
  assert.equal(await readFile(lockPath, "utf8"), foreignReplacement);
  releaseLock(lockPath, foreignReplacement);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("a live PID without start ticks is unverifiable and bounded by the lease", async () => {
  const root = await tmp();
  const lockPath = join(root, "unknown-start.lock");
  const parts = lockToken().split(":");
  parts[parts.length - 1] = "-";
  const unknown = parts.join(":");
  await writeFile(lockPath, unknown);
  assert.equal(processState(process.pid, parts.slice(2).join(":")), "unverifiable");
  assert.equal(inspectLock(lockPath)?.stale, false);
  assert.equal(tryAcquireLock(lockPath, lockToken()), false);
  assert.equal(await readFile(lockPath, "utf8"), unknown);
  await utimes(lockPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.equal(inspectLock(lockPath)?.stale, true);
  const replacement = lockToken();
  assert.equal(tryAcquireLock(lockPath, replacement), true);
  assert.equal(await readFile(lockPath, "utf8"), replacement);
  releaseLock(lockPath, replacement);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("persistent rename EPERM with no guard is bounded false for sync and async acquisition", async (t) => {
  const root = await tmp();
  const syncLock = join(root, "eperm-sync.lock");
  const asyncLock = join(root, "eperm-async.lock");
  const guardEperm = (): NodeJS.ErrnoException =>
    Object.assign(new Error("simulated guard rename EPERM"), { code: "EPERM" });
  const originalRenameSync = fs.renameSync;
  const originalRename = promises.rename;
  const renameSyncMock = t.mock.method(fs, "renameSync");
  renameSyncMock.mock.mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(".guard")) throw guardEperm();
    return originalRenameSync(from, to);
  });
  const renameAsyncMock = t.mock.method(promises, "rename");
  renameAsyncMock.mock.mockImplementation(async (from: Parameters<typeof promises.rename>[0], to: Parameters<typeof promises.rename>[1]) => {
    if (String(to).endsWith(".guard")) throw guardEperm();
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const syncStarted = Date.now();
  assert.equal(tryAcquireLock(syncLock, lockToken()), false);
  assert.ok(Date.now() - syncStarted < 1_000, "sync guard acquisition is bounded");
  const asyncStarted = Date.now();
  assert.equal(await tryAcquireLockAsync(asyncLock, lockToken()), false);
  assert.ok(Date.now() - asyncStarted < 1_000, "async guard acquisition is bounded");
  await assert.rejects(stat(`${syncLock}.guard`), { code: "ENOENT" });
  await assert.rejects(stat(`${asyncLock}.guard`), { code: "ENOENT" });
});

test("one token can own distinct lock paths and duplicate release does not remove a successor", async () => {
  const root = await tmp();
  const firstPath = join(root, "first.lock");
  const secondPath = join(root, "second.lock");
  const token = lockToken();
  assert.equal(tryAcquireLock(firstPath, token), true);
  assert.equal(tryAcquireLock(secondPath, token), true);
  assert.equal(ownsLock(firstPath, token), true);
  assert.equal(ownsLock(secondPath, token), true);

  releaseLock(secondPath, token);
  await assert.rejects(stat(secondPath), { code: "ENOENT" });
  assert.equal(ownsLock(firstPath, token), true);
  assert.equal(await readFile(firstPath, "utf8"), token);

  const successor = lockToken();
  releaseLock(firstPath, token);
  assert.equal(tryAcquireLock(firstPath, successor), true);
  await releaseLockAsync(firstPath, token);
  releaseLock(firstPath, token);
  assert.equal(ownsLock(firstPath, successor), true);
  assert.equal(await readFile(firstPath, "utf8"), successor);
  releaseLock(firstPath, successor);
  await assert.rejects(stat(firstPath), { code: "ENOENT" });
});

test("concurrent release calls for the same token release at most once", async () => {
  const root = await tmp();
  const lockPath = join(root, "double.lock");
  const token = lockToken();
  assert.equal(tryAcquireLock(lockPath, token), true);
  await Promise.all([releaseLockAsync(lockPath, token), releaseLockAsync(lockPath, token)]);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
  const successor = lockToken();
  assert.equal(tryAcquireLock(lockPath, successor), true);
  await releaseLockAsync(lockPath, token);
  assert.equal(ownsLock(lockPath, successor), true);
  releaseLock(lockPath, successor);
});

test("a failed release keeps ownership so a retry removes the still-held lock", async (t) => {
  const root = await tmp();
  const lockPath = join(root, "retry.lock");
  const token = lockToken();
  assert.equal(tryAcquireLock(lockPath, token), true);
  const originalUnlink = fs.unlinkSync;
  const unlinkMock = t.mock.method(fs, "unlinkSync");
  unlinkMock.mock.mockImplementation((path: fs.PathLike) => {
    if (String(path).endsWith(".claim")) throw Object.assign(new Error("simulated"), { code: "EACCES" });
    return originalUnlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.throws(() => releaseLock(lockPath, token), /simulated/);
  assert.equal(ownsLock(lockPath, token), true, "ownership survives a failed release");
  assert.equal(await readFile(lockPath, "utf8"), token);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  releaseLock(lockPath, token);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("reclaim restores a replacement that appears during the claim and leaves a later replacement untouched", async (t) => {
  const root = await tmp();
  const lockPath = join(root, "race.lock");
  await writeFile(lockPath, lockToken(999_999));
  const snapshot = inspectLock(lockPath);
  assert.ok(snapshot?.stale);
  const originalRename = fs.renameSync;
  let swaps = 0;
  const contender = lockToken();
  const renameMock = t.mock.method(fs, "renameSync");
  renameMock.mock.mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === lockPath && swaps++ === 0) {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, lockToken());
    }
    const result = originalRename(from, to);
    if (String(from) === lockPath && swaps === 1) {
      assert.equal(tryAcquireLock(lockPath, contender), false, "the guard closes the claim window to acquisition");
    }
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.equal(reclaimStaleLock(lockPath, snapshot), false);
  assert.equal(inspectLock(lockPath)?.stale, false);
  await unlink(lockPath);
  await writeFile(lockPath, lockToken(999_999));
  const secondSnapshot = inspectLock(lockPath);
  assert.ok(secondSnapshot?.stale);
  const laterToken = lockToken();
  renameMock.mock.mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    const result = originalRename(from, to);
    if (String(from) === lockPath) fs.writeFileSync(lockPath, laterToken);
    return result;
  });
  assert.equal(reclaimStaleLock(lockPath, secondSnapshot), true);
  assert.equal(await readFile(lockPath, "utf8"), laterToken);
  assert.equal(inspectLock(lockPath)?.stale, false);
});

test("corrupt guard files and subdirectories do not block stale lock reclamation", async () => {
  const root = await tmp();
  const fileGuardLock = join(root, "file-guard.lock");
  await writeFile(fileGuardLock, lockToken(999_999));
  await writeFile(`${fileGuardLock}.guard`, "junk");
  const fileGuardToken = lockToken();
  assert.equal(tryAcquireLock(fileGuardLock, fileGuardToken), true);
  releaseLock(fileGuardLock, fileGuardToken);

  const directoryGuardLock = join(root, "dir-guard.lock");
  await writeFile(directoryGuardLock, lockToken(999_999));
  await mkdir(join(`${directoryGuardLock}.guard`, "junk"), { recursive: true });
  const directoryGuardToken = lockToken();
  assert.equal(tryAcquireLock(directoryGuardLock, directoryGuardToken), true);
  assert.equal(await readFile(directoryGuardLock, "utf8"), directoryGuardToken);
  releaseLock(directoryGuardLock, directoryGuardToken);
  await assert.rejects(stat(directoryGuardLock), { code: "ENOENT" });
});

test("release removes only its acquired inode even when the token content matches", async () => {
  const root = await tmp();
  const lockPath = join(root, "release.lock");
  const token = lockToken();
  assert.equal(tryAcquireLock(lockPath, token), true);
  assert.equal(ownsLock(lockPath, token), true);
  const original = await stat(lockPath);

  await unlink(lockPath);
  await writeFile(lockPath, token);
  const replacement = await stat(lockPath);
  assert.notEqual(replacement.ino, original.ino);

  releaseLock(lockPath, token);
  assert.equal(ownsLock(lockPath, token), false);
  assert.equal(await readFile(lockPath, "utf8"), token);
});

test("reclaim verifies the inspected inode and leaves a replacement lock untouched", async () => {
  const root = await tmp();
  const lockPath = join(root, "reclaim.lock");
  await writeFile(lockPath, lockToken(999_999));
  const snapshot = inspectLock(lockPath);
  assert.ok(snapshot?.stale);

  await unlink(lockPath);
  const replacementToken = lockToken();
  await writeFile(lockPath, replacementToken);
  const replacement = await stat(lockPath);

  assert.equal(reclaimStaleLock(lockPath, snapshot), false);
  const after = await stat(lockPath);
  assert.equal(after.ino, replacement.ino);
  assert.equal(await readFile(lockPath, "utf8"), replacementToken);
});
