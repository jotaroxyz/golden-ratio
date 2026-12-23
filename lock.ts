import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import {
  type FileHandle, link as linkAsync, lstat as lstatAsync, mkdir as mkdirAsync, open as openAsync,
  readdir as readdirAsync, rename as renameAsync, rm as rmAsync, rmdir as rmdirAsync, unlink as unlinkAsync,
} from "node:fs/promises";
import { join } from "node:path";
import { processIdentity, processState } from "./fs.ts";

/**
 * One ownership-safe lock algorithm shared by every lock in the bundle: a lock file holds a
 * `pid:uuid:host:boot:pidNamespace:startTicks` token so PID reuse, reboots, and foreign namespaces are
 * classified explicitly. Acquisition/release move the lock aside atomically under a guard directory
 * instead of path-based check-then-unlink, so a replacement lock is restored rather than deleted.
 * Unverifiable foreign identities expire only after a heartbeat-maintained lease.
 */
export const lockToken = (pid = process.pid): string => `${pid}:${randomUUID()}:${processIdentity(pid)}`;

const LEASE_MS = 8_000;
const HEARTBEAT_MS = 3_000;

export interface LockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly stale: boolean;
}

interface Ownership {
  readonly dev: number;
  readonly ino: number;
  timer?: NodeJS.Timeout;
}

const ownership = new Map<string, Map<string, Ownership>>();
const tempSibling = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;
const isCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;

interface LockFile {
  readonly dev: number;
  readonly ino: number;
  readonly content: string;
  readonly mtimeMs: number;
}

function readLockFile(path: string): LockFile | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    return { dev: info.dev, ino: info.ino, content: readFileSync(fd, "utf8"), mtimeMs: info.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

async function readLockFileAsync(path: string): Promise<LockFile | undefined> {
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
    return { dev: info.dev, ino: info.ino, content, mtimeMs: info.mtimeMs };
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
  if (parts.length !== 6 && parts.length !== 5) return undefined;
  if (parts.some((part) => part === "")) return undefined;
  const [owner] = parts;
  if (owner === undefined) return undefined;
  const pid = Number(owner);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return { pid, identity: parts.slice(2).join(":") };
}

/** Unknown foreign identities are bounded by the lease refreshed by the owner's heartbeat; local identities use process identity. */
function tokenStaleAt(content: string, mtimeMs: number): boolean {
  const parsed = parseToken(content);
  if (parsed === undefined) return true;
  const state = processState(parsed.pid, parsed.identity);
  if (state === "dead") return true;
  if (state === "alive") return false;
  return Date.now() - mtimeMs > LEASE_MS;
}

function tokenAliveAt(content: string, mtimeMs: number): boolean {
  return !tokenStaleAt(content, mtimeMs);
}

function discardTemp(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function stopHeartbeat(entry: Ownership): void {
  if (entry.timer !== undefined) {
    clearInterval(entry.timer);
    entry.timer = undefined;
  }
}

function startHeartbeat(path: string, entry: Ownership): void {
  if (entry.timer !== undefined) return;
  const timer = setInterval(() => {
    try {
      const info = statSync(path);
      if (info.dev !== entry.dev || info.ino !== entry.ino) {
        stopHeartbeat(entry);
        return;
      }
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      stopHeartbeat(entry);
    }
  }, HEARTBEAT_MS);
  timer.unref();
  entry.timer = timer;
}

function claimOwnership(path: string, token: string): Ownership | undefined {
  const tokens = ownership.get(path);
  const entry = tokens?.get(token);
  if (tokens === undefined || entry === undefined) return undefined;
  tokens.delete(token);
  if (tokens.size === 0) ownership.delete(path);
  return entry;
}

function restoreOwnership(path: string, token: string, entry: Ownership): void {
  let tokens = ownership.get(path);
  if (tokens === undefined) {
    tokens = new Map();
    ownership.set(path, tokens);
  }
  if (!tokens.has(token)) tokens.set(token, entry);
}

function recordOwnership(path: string, token: string, created: { readonly dev: number; readonly ino: number }): void {
  let tokens = ownership.get(path);
  if (tokens === undefined) {
    tokens = new Map();
    ownership.set(path, tokens);
  }
  const previous = tokens.get(token);
  if (previous !== undefined) stopHeartbeat(previous);
  const entry: Ownership = { dev: created.dev, ino: created.ino };
  tokens.set(token, entry);
  startHeartbeat(path, entry);
}

interface CreatedLock {
  readonly dev: number;
  readonly ino: number;
}

function createExclusive(path: string, content: string): CreatedLock | undefined {
  const temp = tempSibling(path);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, content);
    const info = fstatSync(fd);
    try {
      linkSync(temp, path);
    } catch (error) {
      if (isCode(error, "EEXIST")) return undefined;
      throw error;
    }
    return { dev: info.dev, ino: info.ino };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
      discardTemp(temp);
    }
  }
}

async function createExclusiveAsync(path: string, content: string): Promise<CreatedLock | undefined> {
  const temp = tempSibling(path);
  let handle: FileHandle | undefined;
  try {
    handle = await openAsync(temp, "wx", 0o600);
    await handle.writeFile(content);
    const info = await handle.stat();
    try {
      await linkAsync(temp, path);
    } catch (error) {
      if (isCode(error, "EEXIST")) return undefined;
      throw error;
    }
    return { dev: info.dev, ino: info.ino };
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
      await unlinkAsync(temp).catch(() => {});
    }
  }
}

interface ClaimedLock extends LockFile {
  readonly temp: string;
}

/** Atomically detach the path into a unique claim name before inspecting it; absent path returns undefined. */
function claimAside(path: string): ClaimedLock | undefined {
  const temp = `${path}.${process.pid}.${randomUUID()}.claim`;
  try {
    renameSync(path, temp);
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let current: LockFile | undefined;
  try {
    current = readLockFile(temp);
  } catch (error) {
    restoreClaimed(temp, path);
    throw error;
  }
  if (current === undefined) return undefined;
  return { temp, ...current };
}

async function claimAsideAsync(path: string): Promise<ClaimedLock | undefined> {
  const temp = `${path}.${process.pid}.${randomUUID()}.claim`;
  try {
    await renameAsync(path, temp);
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let current: LockFile | undefined;
  try {
    current = await readLockFileAsync(temp);
  } catch (error) {
    await restoreClaimedAsync(temp, path);
    throw error;
  }
  if (current === undefined) return undefined;
  return { temp, ...current };
}

/** Restore a claimed object to the original path only when no newer lock occupies it. */
function restoreClaimed(temp: string, path: string): void {
  try {
    linkSync(temp, path);
  } catch {
    return;
  }
  try {
    unlinkSync(temp);
  } catch {}
}

async function restoreClaimedAsync(temp: string, path: string): Promise<void> {
  try {
    await linkAsync(temp, path);
  } catch {
    return;
  }
  try {
    await unlinkAsync(temp);
  } catch {}
}

function inspectLockUnlocked(path: string): LockSnapshot | undefined {
  const current = readLockFile(path);
  if (current === undefined) return undefined;
  return { dev: current.dev, ino: current.ino, stale: tokenStaleAt(current.content, current.mtimeMs) };
}

async function inspectLockUnlockedAsync(path: string): Promise<LockSnapshot | undefined> {
  const current = await readLockFileAsync(path);
  if (current === undefined) return undefined;
  return { dev: current.dev, ino: current.ino, stale: tokenStaleAt(current.content, current.mtimeMs) };
}

export function inspectLock(path: string): LockSnapshot | undefined {
  return inspectLockUnlocked(path);
}

function reclaimStaleLockUnlocked(path: string, snapshot: LockSnapshot): boolean {
  if (!snapshot.stale) return false;
  const claimed = claimAside(path);
  if (claimed === undefined) return true;
  if (claimed.dev !== snapshot.dev || claimed.ino !== snapshot.ino || tokenAliveAt(claimed.content, claimed.mtimeMs)) {
    restoreClaimed(claimed.temp, path);
    return false;
  }
  try {
    unlinkSync(claimed.temp);
    return true;
  } catch (error) {
    restoreClaimed(claimed.temp, path);
    if (isCode(error, "ENOENT")) return true;
    throw error;
  }
}

async function reclaimStaleLockUnlockedAsync(path: string, snapshot: LockSnapshot): Promise<boolean> {
  if (!snapshot.stale) return false;
  const claimed = await claimAsideAsync(path);
  if (claimed === undefined) return true;
  if (claimed.dev !== snapshot.dev || claimed.ino !== snapshot.ino || tokenAliveAt(claimed.content, claimed.mtimeMs)) {
    await restoreClaimedAsync(claimed.temp, path);
    return false;
  }
  try {
    await unlinkAsync(claimed.temp);
    return true;
  } catch (error) {
    await restoreClaimedAsync(claimed.temp, path);
    if (isCode(error, "ENOENT")) return true;
    throw error;
  }
}

export function reclaimStaleLock(path: string, snapshot: LockSnapshot): boolean {
  if (!snapshot.stale) return false;
  return withGuard(path, 1_000, () => reclaimStaleLockUnlocked(path, snapshot), () => false);
}

function releaseOwnedUnlocked(path: string, token: string, expected: Ownership): void {
  const claimed = claimAside(path);
  if (claimed === undefined) return;
  if (claimed.content !== token || claimed.dev !== expected.dev || claimed.ino !== expected.ino) {
    restoreClaimed(claimed.temp, path);
    return;
  }
  try {
    unlinkSync(claimed.temp);
  } catch (error) {
    restoreClaimed(claimed.temp, path);
    if (isCode(error, "ENOENT")) return;
    throw error;
  }
}

async function releaseOwnedUnlockedAsync(path: string, token: string, expected: Ownership): Promise<void> {
  const claimed = await claimAsideAsync(path);
  if (claimed === undefined) return;
  if (claimed.content !== token || claimed.dev !== expected.dev || claimed.ino !== expected.ino) {
    await restoreClaimedAsync(claimed.temp, path);
    return;
  }
  try {
    await unlinkAsync(claimed.temp);
  } catch (error) {
    await restoreClaimedAsync(claimed.temp, path);
    if (isCode(error, "ENOENT")) return;
    throw error;
  }
}

/** Remove our lock only when the path still holds both our token and our acquired inode. Ownership is consumed synchronously. */
export function releaseLock(path: string, token: string): void {
  const expected = claimOwnership(path, token);
  if (expected === undefined) return;
  try {
    const lease = acquireGuard(path, 1_000);
    if (lease === undefined) throw new Error(`timed out waiting for lock guard: ${path}`);
    try {
      releaseOwnedUnlocked(path, token, expected);
    } finally {
      releaseGuard(lease);
    }
    stopHeartbeat(expected);
  } catch (error) {
    restoreOwnership(path, token, expected);
    throw error;
  }
}

export async function releaseLockAsync(path: string, token: string): Promise<void> {
  const expected = claimOwnership(path, token);
  if (expected === undefined) return;
  try {
    const lease = await acquireGuardAsync(path, 1_000);
    if (lease === undefined) throw new Error(`timed out waiting for lock guard: ${path}`);
    try {
      await releaseOwnedUnlockedAsync(path, token, expected);
    } finally {
      await releaseGuardAsync(lease);
    }
    stopHeartbeat(expected);
  } catch (error) {
    restoreOwnership(path, token, expected);
    throw error;
  }
}

function tryAcquireLockUnlocked(path: string, token: string): boolean {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = inspectLockUnlocked(path);
    if (snapshot === undefined) {
      const created = createExclusive(path, token);
      if (created === undefined) continue;
      recordOwnership(path, token, created);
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
      const created = await createExclusiveAsync(path, token);
      if (created === undefined) continue;
      recordOwnership(path, token, created);
      return true;
    }
    if (!snapshot.stale || !await reclaimStaleLockUnlockedAsync(path, snapshot)) return false;
  }
  return false;
}

/**
 * Try once to acquire the lock, reclaiming a corrupt, reused-PID, rebooted, or dead-owner lock on the way.
 * Every acquisition mutates under the guard: a reclaim/release may have moved a mismatched lock aside while
 * holding the guard, and an unguarded create in that window would split ownership with the lock being restored.
 */
export function tryAcquireLock(path: string, token: string): boolean {
  const preview = inspectLockUnlocked(path);
  if (preview !== undefined && !preview.stale) return false;
  return withGuard(path, 50, () => tryAcquireLockUnlocked(path, token), () => false);
}

export async function tryAcquireLockAsync(path: string, token: string): Promise<boolean> {
  const preview = await inspectLockUnlockedAsync(path);
  if (preview !== undefined && !preview.stale) return false;
  return withGuardAsync(path, 50, () => tryAcquireLockUnlockedAsync(path, token), () => false);
}

/** True while the lock file still holds our token in the inode we acquired. */
export function ownsLock(path: string, token: string): boolean {
  const expected = ownership.get(path)?.get(token);
  if (expected === undefined) return false;
  const current = readLockFile(path);
  return current !== undefined && current.content === token && current.dev === expected.dev && current.ino === expected.ino;
}

const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number): void => {
  Atomics.wait(waitBuffer, 0, 0, ms);
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const guardDirectory = (path: string): string => `${path}.guard`;

interface GuardLease {
  readonly directory: string;
  readonly ownerFile: string;
}

function guardPathExists(directory: string): boolean {
  try {
    lstatSync(directory);
    return true;
  } catch (error) {
    return !isCode(error, "ENOENT") && !isCode(error, "ENOTDIR");
  }
}

async function guardPathExistsAsync(directory: string): Promise<boolean> {
  try {
    await lstatAsync(directory);
    return true;
  } catch (error) {
    return !isCode(error, "ENOENT") && !isCode(error, "ENOTDIR");
  }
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
      if (isCode(error, "EEXIST") || isCode(error, "ENOTEMPTY") || isCode(error, "ENOTDIR")
        || isCode(error, "EISDIR")) return undefined;
      if (isCode(error, "EPERM") && guardPathExists(directory)) return undefined;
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
    await writeFilePromise(join(temp, ownerFile), token);
    try {
      await renameAsync(temp, directory);
      renamed = true;
      return { directory, ownerFile };
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTEMPTY") || isCode(error, "ENOTDIR")
        || isCode(error, "EISDIR")) return undefined;
      if (isCode(error, "EPERM") && await guardPathExistsAsync(directory)) return undefined;
      throw error;
    }
  } finally {
    if (!renamed) await rmAsync(temp, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeFilePromise(path: string, content: string): Promise<void> {
  const handle = await openAsync(path, "wx", 0o600);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

interface GuardEntry {
  readonly content: string;
  readonly mtimeMs: number;
}

function readGuardEntry(path: string): GuardEntry | undefined {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    return { content: readFileSync(fd, "utf8"), mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

async function readGuardEntryAsync(path: string): Promise<GuardEntry | undefined> {
  let info;
  try {
    info = await lstatAsync(path);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  let handle: FileHandle;
  try {
    handle = await openAsync(path, "r");
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    return { content: await handle.readFile("utf8"), mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

function removeEmptyGuard(directory: string): "gone" | "busy" {
  try {
    rmdirSync(directory);
    return "gone";
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTEMPTY") || isCode(error, "EEXIST") || isCode(error, "EPERM")
      || isCode(error, "EACCES") || isCode(error, "ENOTDIR")) return "busy";
    throw error;
  }
}

async function removeEmptyGuardAsync(directory: string): Promise<"gone" | "busy"> {
  try {
    await rmdirAsync(directory);
    return "gone";
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    if (isCode(error, "ENOTEMPTY") || isCode(error, "EEXIST") || isCode(error, "EPERM")
      || isCode(error, "EACCES") || isCode(error, "ENOTDIR")) return "busy";
    throw error;
  }
}

function inspectGuard(directory: string): "gone" | "busy" {
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return "gone";
    throw error;
  }
  if (!info.isDirectory()) {
    try {
      unlinkSync(directory);
    } catch (error) {
      if (!isCode(error, "ENOENT")) return "busy";
    }
    return "gone";
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return "gone";
    throw error;
  }
  if (names.length === 0) return removeEmptyGuard(directory);
  for (const name of names) {
    const entry = readGuardEntry(join(directory, name));
    if (entry !== undefined && tokenAliveAt(entry.content, entry.mtimeMs)) return "busy";
  }
  for (const name of names) {
    try {
      rmSync(join(directory, name), { recursive: true, force: true });
    } catch (error) {
      if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR")) return "busy";
    }
  }
  return removeEmptyGuard(directory);
}

async function inspectGuardAsync(directory: string): Promise<"gone" | "busy"> {
  let info;
  try {
    info = await lstatAsync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return "gone";
    throw error;
  }
  if (!info.isDirectory()) {
    try {
      await unlinkAsync(directory);
    } catch (error) {
      if (!isCode(error, "ENOENT")) return "busy";
    }
    return "gone";
  }
  let names: string[];
  try {
    names = await readdirAsync(directory);
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return "gone";
    throw error;
  }
  if (names.length === 0) return removeEmptyGuardAsync(directory);
  for (const name of names) {
    const entry = await readGuardEntryAsync(join(directory, name));
    if (entry !== undefined && tokenAliveAt(entry.content, entry.mtimeMs)) return "busy";
  }
  for (const name of names) {
    try {
      await rmAsync(join(directory, name), { recursive: true, force: true });
    } catch (error) {
      if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR")) return "busy";
    }
  }
  return removeEmptyGuardAsync(directory);
}

function acquireGuard(path: string, timeoutMs: number): GuardLease | undefined {
  const directory = guardDirectory(path);
  const token = lockToken();
  const ownerFile = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let delay = 1;
  for (;;) {
    let lease: GuardLease | undefined;
    try {
      lease = createGuardLease(directory, token, ownerFile);
    } catch (error) {
      if (!isCode(error, "EPERM")) throw error;
    }
    if (lease !== undefined) return lease;
    if (inspectGuard(directory) === "gone") {
      if (Date.now() >= deadline) return undefined;
      sleepSync(delay);
      delay = Math.min(delay * 2, 10);
      continue;
    }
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
    let lease: GuardLease | undefined;
    try {
      lease = await createGuardLeaseAsync(directory, token, ownerFile);
    } catch (error) {
      if (!isCode(error, "EPERM")) throw error;
    }
    if (lease !== undefined) return lease;
    if (await inspectGuardAsync(directory) === "gone") {
      if (Date.now() >= deadline) return undefined;
      await sleep(delay + Math.random() * delay);
      delay = Math.min(delay * 2, 20);
      continue;
    }
    if (Date.now() >= deadline) return undefined;
    await sleep(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 20);
  }
}

function releaseGuard(lease: GuardLease): void {
  const ownerPath = join(lease.directory, lease.ownerFile);
  let released = false;
  try {
    unlinkSync(ownerPath);
    released = true;
  } catch (error) {
    if (isCode(error, "ENOENT")) released = true;
  }
  if (!released) {
    try {
      rmSync(lease.directory, { recursive: true, force: true });
    } catch {}
    return;
  }
  try {
    rmdirSync(lease.directory);
  } catch {}
}

async function releaseGuardAsync(lease: GuardLease): Promise<void> {
  const ownerPath = join(lease.directory, lease.ownerFile);
  let released = false;
  try {
    await unlinkAsync(ownerPath);
    released = true;
  } catch (error) {
    if (isCode(error, "ENOENT")) released = true;
  }
  if (!released) {
    await rmAsync(lease.directory, { recursive: true, force: true }).catch(() => {});
    return;
  }
  await rmdirAsync(lease.directory).catch(() => {});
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
