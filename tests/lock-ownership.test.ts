import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspectLock, lockToken, ownsLock, reclaimStaleLock, releaseLock, tryAcquireLock } from "../lock.ts";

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

  const reusedPid = lockToken().split(":");
  reusedPid[4] = "0";
  await writeFile(lockPath, reusedPid.join(":"));
  assert.equal(inspectLock(lockPath)?.stale, true);
  const reuseReplacement = lockToken();
  assert.equal(tryAcquireLock(lockPath, reuseReplacement), true);
  assert.equal(await readFile(lockPath, "utf8"), reuseReplacement);
  releaseLock(lockPath, reuseReplacement);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("a live lock in another PID namespace is never stolen", async () => {
  const root = await tmp();
  const lockPath = join(root, "foreign.lock");
  const parts = lockToken().split(":");
  parts[3] = "foreign-namespace";
  const foreign = parts.join(":");
  await writeFile(lockPath, foreign);

  assert.equal(inspectLock(lockPath)?.stale, false);
  assert.equal(tryAcquireLock(lockPath, lockToken()), false);
  assert.equal(await readFile(lockPath, "utf8"), foreign);
  assert.deepEqual(await readdir(root), ["foreign.lock"]);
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
