import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import {
  type FileHandle, link as linkAsync, mkdir as mkdirAsync, open as openAsync, readFile as readFileAsync,
  readdir as readdirAsync, rename as renameAsync, rm as rmAsync, rmdir as rmdirAsync,
  unlink as unlinkAsync, writeFile as writeFileAsync,
} from "node:fs/promises";
import { join } from "node:path";
import { isProcessAlive, processIdentity } from "./fs.ts";

/**
 * One ownership-safe lock algorithm shared by every lock in the bundle: a lock file holds a
 * `pid:uuid:boot:pidNamespace:startTicks` token so PID reuse and foreign PID namespaces are not
 * mistaken for liveness. Mutations are serialized by a non-empty guard directory whose unique
 * owner marker allows stale reclamation without ever deleting a replacement lock.
 */
export const lockToken = (pid = process.pid): string => `${pid}:${randomUUID()}:${processIdentity(pid)}`;

export interface LockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly stale: boolean;
}

interface Ownership {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

const ownership = new Map<string, Ownership>();
const tempSibling = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;
const isCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;

function readLockFile(path: string): { dev: number; ino: number; content: string } | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    return { dev: info.dev, ino: info.ino, content: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

async function readLockFileAsync(path: string): Promise<{ dev: number; ino: number; content: string } | undefined> {
  let handle: FileHandle;
  try {
    handle = await openAsync(path, "r");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    const content = await handle.readFile("utf8");
    return { dev: info.dev, ino: info.ino, content };
  } finally {
    await handle.close();
  }
}

export function lockOwner(content: string): number | undefined {
  const parsed = Number(content.trim().split(":", 1)[0]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

interface ParsedToken {
  readonly pid: number;
  readonly identity: string;
}

function parseToken(content: string): ParsedToken | undefined {
  const parts = content.trim().split(":");
  if (parts.length !== 5) return undefined;
  const owner = parts[0];
  const uuid = parts[1];
  const boot = parts[2];
  const namespace = parts[3];
  const start = parts[4];
  if (owner === undefined || uuid === undefined || boot === undefined || namespace === undefined || start === undefined) return undefined;
  if (owner === "" || uuid === "" || boot === "" || namespace === "" || start === "") return undefined;
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return { pid, identity: `${boot}:${namespace}:${start}` };
}

function tokenAlive(content: string): boolean {
  const parsed = parseToken(content);
  return parsed !== undefined && isProcessAlive(parsed.pid, parsed.identity);
}

function discardTemp(path: string): void { try { unlinkSync(path); } catch {} }

function createExclusive(path: string, content: string): boolean {
  const temp = tempSibling(path);
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    linkSync(temp, path);
    return true;
  } catch (error) {
    if (!isCode(error, "EEXIST")) throw error;
    return false;
  } finally {
    discardTemp(temp);
  }
}

async function createExclusiveAsync(path: string, content: string): Promise<boolean> {
  const temp = tempSibling(path);
  try {
    await writeFileAsync(temp, content, { mode: 0o600 });
    await linkAsync(temp, path);
    return true;
  } catch (error) {
    if (!isCode(error, "EEXIST")) throw error;
    return false;
  } finally {
    await unlinkAsync(temp).catch(() => {});
  }
}

function inspectLockUnlocked(path: string): LockSnapshot | undefined {
  const current = readLockFile(path);
  if (current === undefined) return undefined;
  return { dev: current.dev, ino: current.ino, stale: !tokenAlive(current.content) };
}

async function inspectLockUnlockedAsync(path: string): Promise<LockSnapshot | undefined> {
  const current = await readLockFileAsync(path);
  if (current === undefined) return undefined;
  return { dev: current.dev, ino: current.ino, stale: !tokenAlive(current.content) };
}

export function inspectLock(path: string): LockSnapshot | undefined {
  return inspectLockUnlocked(path);
}

function reclaimStaleLockUnlocked(path: string, snapshot: LockSnapshot): boolean {
  if (!snapshot.stale) return false;
  const current = readLockFile(path);
  if (current === undefined) return true;
  if (current.dev !== snapshot.dev || current.ino !== snapshot.ino) return false;
  if (tokenAlive(current.content)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return isCode(error, "ENOENT");
  }
}

async function reclaimStaleLockUnlockedAsync(path: string, snapshot: LockSnapshot): Promise<boolean> {
  if (!snapshot.stale) return false;
  const current = await readLockFileAsync(path);
  if (current === undefined) return true;
  if (current.dev !== snapshot.dev || current.ino !== snapshot.ino) return false;
  if (tokenAlive(current.content)) return false;
  try {
    await unlinkAsync(path);
    return true;
  } catch (error) {
    return isCode(error, "ENOENT");
  }
}

export function reclaimStaleLock(path: string, snapshot: LockSnapshot): boolean {
  if (!snapshot.stale) return false;
  return withGuard(path, 1_000, () => reclaimStaleLockUnlocked(path, snapshot), () => false);
}

function releaseOwnedUnlocked(path: string, token: string): void {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return;
  try {
    const current = readLockFile(path);
    if (current === undefined || current.content !== token || current.dev !== expected.dev || current.ino !== expected.ino) return;
    try {
      unlinkSync(path);
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
    }
  } finally {
    ownership.delete(token);
  }
}

async function releaseOwnedUnlockedAsync(path: string, token: string): Promise<void> {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return;
  try {
    const current = await readLockFileAsync(path);
    if (current === undefined || current.content !== token || current.dev !== expected.dev || current.ino !== expected.ino) return;
    try {
      await unlinkAsync(path);
    } catch (error) {
      if (!isCode(error, "ENOENT")) throw error;
    }
  } finally {
    ownership.delete(token);
  }
}

function isOwnLiveToken(token: string): boolean {
  const parsed = parseToken(token);
  return parsed !== undefined && parsed.pid === process.pid && parsed.identity === processIdentity();
}

/** Remove our lock only when the path still holds both our token and our acquired inode. */
export function releaseLock(path: string, token: string): void {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return;
  if (isOwnLiveToken(token)) {
    releaseOwnedUnlocked(path, token);
    return;
  }
  withGuard<void>(path, 1_000, () => { releaseOwnedUnlocked(path, token); }, () => { releaseOwnedUnlocked(path, token); });
}

export async function releaseLockAsync(path: string, token: string): Promise<void> {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return;
  if (isOwnLiveToken(token)) {
    await releaseOwnedUnlockedAsync(path, token);
    return;
  }
  const released = await withGuardAsync(path, 1_000, async () => {
    await releaseOwnedUnlockedAsync(path, token);
    return true;
  }, () => false);
  if (!released) await releaseOwnedUnlockedAsync(path, token);
}

function tryAcquireLockUnlocked(path: string, token: string): boolean {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = inspectLockUnlocked(path);
    if (snapshot === undefined) {
      if (!createExclusive(path, token)) continue;
      const created = readLockFile(path);
      if (created === undefined || created.content !== token) return false;
      ownership.set(token, { path, dev: created.dev, ino: created.ino });
      return true;
    }
    if (!snapshot.stale || !reclaimStaleLockUnlocked(path, snapshot)) return false;
  }
  return false;
}

async function tryAcquireLockUnlockedAsync(path: string, token: string): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = await inspectLockUnlockedAsync(path);
    if (snapshot === undefined) {
      if (!await createExclusiveAsync(path, token)) continue;
      const created = await readLockFileAsync(path);
      if (created === undefined || created.content !== token) return false;
      ownership.set(token, { path, dev: created.dev, ino: created.ino });
      return true;
    }
    if (!snapshot.stale || !await reclaimStaleLockUnlockedAsync(path, snapshot)) return false;
  }
  return false;
}

/** Try once to acquire the lock, reclaiming a corrupt, reused-PID, or dead-owner lock on the way. */
export function tryAcquireLock(path: string, token: string): boolean {
  const preview = inspectLockUnlocked(path);
  if (preview !== undefined && !preview.stale) return false;
  if (preview === undefined && createExclusive(path, token)) {
    const created = readLockFile(path);
    if (created === undefined || created.content !== token) return false;
    ownership.set(token, { path, dev: created.dev, ino: created.ino });
    return true;
  }
  return withGuard(path, 50, () => tryAcquireLockUnlocked(path, token), () => false);
}

export async function tryAcquireLockAsync(path: string, token: string): Promise<boolean> {
  const preview = await inspectLockUnlockedAsync(path);
  if (preview !== undefined && !preview.stale) return false;
  if (preview === undefined && await createExclusiveAsync(path, token)) {
    const created = await readLockFileAsync(path);
    if (created === undefined || created.content !== token) return false;
    ownership.set(token, { path, dev: created.dev, ino: created.ino });
    return true;
  }
  return withGuardAsync(path, 50, () => tryAcquireLockUnlockedAsync(path, token), () => false);
}

/** True while the lock file still holds our token in the inode we acquired. */
export function ownsLock(path: string, token: string): boolean {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return false;
  const current = readLockFile(path);
  return current !== undefined && current.content === token && current.dev === expected.dev && current.ino === expected.ino;
}

const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => { Atomics.wait(waitBuffer, 0, 0, ms); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const guardDirectory = (path: string): string => `${path}.guard`;

interface GuardLease {
  readonly directory: string;
  readonly ownerFile: string;
}

function createGuardLease(directory: string, token: string, ownerFile: string): GuardLease | undefined {
  const temp = `${directory}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    mkdirSync(temp, { mode: 0o700 });
    writeFileSync(join(temp, ownerFile), token, { mode: 0o600 });
    try {
      renameSync(temp, directory);
      renamed = true;
      return { directory, ownerFile };
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTEMPTY") || isCode(error, "ENOTDIR") || isCode(error, "EPERM")) {
        return undefined;
      }
      throw error;
    }
  } finally {
    if (!renamed) rmSync(temp, { recursive: true, force: true });
  }
}

async function createGuardLeaseAsync(directory: string, token: string, ownerFile: string): Promise<GuardLease | undefined> {
  const temp = `${directory}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await mkdirAsync(temp, { mode: 0o700 });
    await writeFileAsync(join(temp, ownerFile), token, { mode: 0o600 });
    try {
      await renameAsync(temp, directory);
      renamed = true;
      return { directory, ownerFile };
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTEMPTY") || isCode(error, "ENOTDIR") || isCode(error, "EPERM")) {
        return undefined;
      }
      throw error;
    }
  } finally {
    if (!renamed) await rmAsync(temp, { recursive: true, force: true }).catch(() => {});
  }
}

function readGuardEntry(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "EISDIR") || isCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

async function readGuardEntryAsync(path: string): Promise<string | undefined> {
  try {
    return await readFileAsync(path, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "EISDIR") || isCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

function inspectGuard(directory: string): "gone" | "busy" {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTDIR")) return "busy";
    throw error;
  }
  if (names.length === 0) {
    try {
      rmdirSync(directory);
      return "gone";
    } catch {
      return "busy";
    }
  }
  for (const name of names) {
    const content = readGuardEntry(join(directory, name));
    if (content !== undefined && tokenAlive(content)) return "busy";
  }
  for (const name of names) {
    try {
      unlinkSync(join(directory, name));
    } catch (error) {
      if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR")) throw error;
    }
  }
  try {
    rmdirSync(directory);
    return "gone";
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTEMPTY") || isCode(error, "EEXIST") || isCode(error, "EPERM")) return "busy";
    throw error;
  }
}

async function inspectGuardAsync(directory: string): Promise<"gone" | "busy"> {
  let names: string[];
  try {
    names = await readdirAsync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTDIR")) return "busy";
    throw error;
  }
  if (names.length === 0) {
    try {
      await rmdirAsync(directory);
      return "gone";
    } catch {
      return "busy";
    }
  }
  for (const name of names) {
    const content = await readGuardEntryAsync(join(directory, name));
    if (content !== undefined && tokenAlive(content)) return "busy";
  }
  for (const name of names) {
    try {
      await unlinkAsync(join(directory, name));
    } catch (error) {
      if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR")) throw error;
    }
  }
  try {
    await rmdirAsync(directory);
    return "gone";
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTEMPTY") || isCode(error, "EEXIST") || isCode(error, "EPERM")) return "busy";
    throw error;
  }
}

function acquireGuard(path: string, timeoutMs: number): GuardLease | undefined {
  const directory = guardDirectory(path);
  const token = lockToken();
  const ownerFile = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let delay = 1;
  for (;;) {
    const lease = createGuardLease(directory, token, ownerFile);
    if (lease !== undefined) return lease;
    if (inspectGuard(directory) === "gone") continue;
    if (Date.now() >= deadline) return undefined;
    sleepSync(delay);
    delay = Math.min(delay * 2, 10);
  }
}

async function acquireGuardAsync(path: string, timeoutMs: number): Promise<GuardLease | undefined> {
  const directory = guardDirectory(path);
  const token = lockToken();
  const ownerFile = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let delay = 1;
  for (;;) {
    const lease = await createGuardLeaseAsync(directory, token, ownerFile);
    if (lease !== undefined) return lease;
    if (await inspectGuardAsync(directory) === "gone") continue;
    if (Date.now() >= deadline) return undefined;
    await sleep(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 20);
  }
}

function releaseGuard(lease: GuardLease): void {
  try {
    unlinkSync(join(lease.directory, lease.ownerFile));
  } catch {
    return;
  }
  try {
    rmdirSync(lease.directory);
  } catch {}
}

async function releaseGuardAsync(lease: GuardLease): Promise<void> {
  try {
    await unlinkAsync(join(lease.directory, lease.ownerFile));
  } catch {
    return;
  }
  try {
    await rmdirAsync(lease.directory);
  } catch {}
}

function withGuard<T>(path: string, timeoutMs: number, run: () => T, fallback: () => T): T {
  const lease = acquireGuard(path, timeoutMs);
  if (lease === undefined) return fallback();
  try {
    return run();
  } finally {
    releaseGuard(lease);
  }
}

async function withGuardAsync<T>(path: string, timeoutMs: number, run: () => Promise<T>, fallback: () => T): Promise<T> {
  const lease = await acquireGuardAsync(path, timeoutMs);
  if (lease === undefined) return fallback();
  try {
    return await run();
  } finally {
    await releaseGuardAsync(lease);
  }
}
