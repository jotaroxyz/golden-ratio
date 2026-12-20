import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAlive } from "./fs.ts";

/**
 * One lock algorithm shared by every lock in the bundle: an exclusive link-create lock file
 * holding a `pid:uuid` token. A lock is stale only when its content is corrupt or its owner
 * process is gone; a live owner is never displaced on age alone.
 */

export const lockToken = (pid = process.pid): string => `${pid}:${randomUUID()}`;

export interface LockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly stale: boolean;
}

const tempSibling = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;

function readContent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function lockOwner(content: string): number | undefined {
  const parsed = Number(content.trim().split(":", 1)[0]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function createExclusive(path: string, content: string): boolean {
  const temp = tempSibling(path);
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

export function inspectLock(path: string): LockSnapshot | undefined {
  let info;
  try {
    info = statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const content = readContent(path);
  if (content === undefined) return undefined;
  const owner = lockOwner(content);
  return { dev: info.dev, ino: info.ino, stale: owner === undefined || !isAlive(owner) };
}

// Atomically move a stale lock aside, then verify the moved file is the stale lock inspected.
// A fresh lock that replaced it in the meantime is restored without overwriting the newer lock.
export function reclaimStaleLock(path: string, snapshot: LockSnapshot): boolean {
  const temp = tempSibling(path);
  try {
    renameSync(path, temp);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  let moved;
  try { moved = statSync(temp); } catch {}
  const sameFile = moved !== undefined && moved.dev === snapshot.dev && moved.ino === snapshot.ino;
  if (!sameFile) {
    try { linkSync(temp, path); } catch {}
    try { unlinkSync(temp); } catch {}
    return false;
  }
  try { unlinkSync(temp); } catch {}
  return true;
}

/** Remove our lock only when its content is still our token. */
export function releaseLock(path: string, token: string): void {
  const current = readContent(path);
  if (current !== token) return;
  const temp = tempSibling(path);
  try {
    renameSync(path, temp);
  } catch {
    return;
  }
  const moved = readContent(temp);
  if (moved !== token) {
    try { linkSync(temp, path); } catch {}
    try { unlinkSync(temp); } catch {}
    return;
  }
  try { unlinkSync(temp); } catch {}
}

/** Try once to acquire the lock, reclaiming a corrupt or dead-owner lock on the way. */
export function tryAcquireLock(path: string, token: string): boolean {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot = inspectLock(path);
    if (snapshot === undefined) {
      if (createExclusive(path, token)) return true;
      continue;
    }
    if (!snapshot.stale || !reclaimStaleLock(path, snapshot)) return false;
  }
  return false;
}

/** True while the lock file still holds our token. */
export function ownsLock(path: string, token: string): boolean {
  return readContent(path) === token;
}
