import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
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

function inspectLockUnlocked(path: string): LockSnapshot | undefined {
  const current = readLockFile(path);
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

export function reclaimStaleLock(path: string, snapshot: LockSnapshot): boolean {
  if (!snapshot.stale) return false;
  return withGuard(path, 1_000, () => reclaimStaleLockUnlocked(path, snapshot), () => false);
}

function releaseLockUnlocked(path: string, token: string): void {
  const expected = ownership.get(token);
  if (expected === undefined || expected.path !== path) return;
  const current = readLockFile(path);
  if (current === undefined || current.content !== token || current.dev !== expected.dev || current.ino !== expected.ino) {
    ownership.delete(token);
    return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  ownership.delete(token);
}

/** Remove our lock only when the path still holds both our token and our acquired inode. */
export function releaseLock(path: string, token: string): void {
  withGuard<void>(path, 1_000, () => { releaseLockUnlocked(path, token); }, () => undefined);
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

/** Try once to acquire the lock, reclaiming a corrupt, reused-PID, or dead-owner lock on the way. */
export function tryAcquireLock(path: string, token: string): boolean {
  const preview = inspectLockUnlocked(path);
  if (preview !== undefined && !preview.stale) return false;
  return withGuard(path, 50, () => tryAcquireLockUnlocked(path, token), () => false);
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
const guardDirectory = (path: string): string => `${path}.guard`;

interface GuardLease {
  readonly directory: string;
  readonly ownerFile: string;
}

function createGuardLease(directory: string, token: string, ownerFile: string): GuardLease | undefined {
  const temp = `${directory}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(temp, { mode: 0o700 });
    writeFileSync(join(temp, ownerFile), token, { mode: 0o600 });
    try {
      renameSync(temp, directory);
      return { directory, ownerFile };
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTEMPTY") || isCode(error, "ENOTDIR") || isCode(error, "EPERM")) {
        return undefined;
      }
      throw error;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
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

function acquireGuard(path: string, timeoutMs: number): GuardLease | undefined {
  const directory = guardDirectory(path);
  const token = lockToken();
  const ownerFile = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lease = createGuardLease(directory, token, ownerFile);
    if (lease !== undefined) return lease;
    if (inspectGuard(directory) === "gone") continue;
    if (Date.now() >= deadline) return undefined;
    sleepSync(1);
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

function withGuard<T>(path: string, timeoutMs: number, run: () => T, fallback: () => T): T {
  const lease = acquireGuard(path, timeoutMs);
  if (lease === undefined) return fallback();
  try {
    return run();
  } finally {
    releaseGuard(lease);
  }
}
