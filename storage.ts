import { randomUUID } from "node:crypto";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { atomicWriteFile, atomicWriteFileSync, isAlive } from "./fs.ts";

const LOCK_STALE_MS = 5_000;
// A waiter outlives the stale threshold so a crashed holder's lock is recoverable in one call.
const LOCK_WAIT_MS = 10_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tempSibling = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;

interface LockSnapshot {
  dev: number;
  ino: number;
  stale: boolean;
}

const lockPidFromContent = (content: string): number | undefined => {
  const parsed = Number(content.trim().split(":", 1)[0]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const createExclusive = async (path: string, content: string): Promise<boolean> => {
  const temp = tempSibling(path);
  try {
    await writeFile(temp, content, { mode: 0o600 });
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
};

const snapshotLock = async (path: string): Promise<LockSnapshot | undefined> => {
  try {
    const info = await stat(path);
    const content = await readFile(path, "utf8").catch(() => undefined);
    const owner = content === undefined ? undefined : lockPidFromContent(content);
    const stale = Date.now() - info.mtimeMs > LOCK_STALE_MS || (owner !== undefined && !isAlive(owner));
    return { dev: info.dev, ino: info.ino, stale };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

// Atomically move a stale lock aside, then verify the moved file is the stale lock we inspected.
// If a fresh lock replaced it in the meantime, restore it without overwriting any newer lock.
const reclaimStaleLock = async (path: string, snapshot: LockSnapshot): Promise<boolean> => {
  const temp = tempSibling(path);
  try {
    await rename(path, temp);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const moved = await stat(temp).catch(() => undefined);
  const sameFile = moved !== undefined && moved.dev === snapshot.dev && moved.ino === snapshot.ino;
  if (!sameFile) {
    await link(temp, path).catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    return false;
  }
  await rm(temp, { force: true }).catch(() => {});
  return true;
};

const releaseFileLock = async (path: string, token: string): Promise<void> => {
  const current = await readFile(path, "utf8").catch(() => undefined);
  if (current !== token) return;
  const temp = tempSibling(path);
  try {
    await rename(path, temp);
  } catch {
    return;
  }
  const moved = await readFile(temp, "utf8").catch(() => undefined);
  if (moved !== token) {
    await link(temp, path).catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    return;
  }
  await rm(temp, { force: true }).catch(() => {});
};

/**
 * Serialize read-merge-write across processes with a token lock file. The in-process mutation queue
 * only covers this process; every read-merge-write section needs the cross-process lock too.
 */
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (await createExclusive(lockPath, token)) break;
    const snapshot = await snapshotLock(lockPath);
    if (snapshot === undefined) continue;
    if (snapshot.stale && await reclaimStaleLock(lockPath, snapshot)) continue;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
    await sleep(5 + Math.random() * 15);
  }
  try {
    return await run();
  } finally {
    await releaseFileLock(lockPath, token);
  }
}

/** Serialize in-process mutations targeting the same path through the host file mutation queue. */
export function withPathMutationQueue<T>(path: string, run: () => Promise<T>): Promise<T> {
  return withFileMutationQueue(path, run);
}

/** Read UTF-8 text for an authoritative document: only a missing file reads as undefined. */
export async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readTextFileSync(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read an authoritative JSON document. A missing file reads as undefined and a value that fails the
 * caller's validator is treated as absent, but unreadable files and malformed JSON throw instead of
 * masquerading as missing state.
 */
export async function readJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  const text = await readTextFile(path);
  if (text === undefined) return undefined;
  const value: unknown = JSON.parse(text);
  return validate(value) ? value : undefined;
}

export function readJsonFileSync<T>(path: string, validate: (value: unknown) => value is T): T | undefined {
  const text = readTextFileSync(path);
  if (text === undefined) return undefined;
  const value: unknown = JSON.parse(text);
  return validate(value) ? value : undefined;
}

/** Read a disposable cache/snapshot: any read, parse, or validation failure is a cache miss. */
export async function readCachedJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return validate(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readCachedJsonFileSync<T>(path: string, validate: (value: unknown) => value is T): T | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return validate(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Atomically write JSON with an optional indentation and a trailing newline. */
export async function writeJsonFile(path: string, value: unknown, indent?: number): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, indent)}\n`);
}

export function writeJsonFileSync(path: string, value: unknown): void {
  atomicWriteFileSync(path, `${JSON.stringify(value)}\n`);
}

const directoryEntries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

/** JSON records watched by inode/mtime signature so repeated reads skip unchanged files. */
export class JsonDirectory {
  private readonly cache = new Map<string, { stamp?: string; value: unknown }>();
  private readonly changed = new Set<string>();
  private scan = true;
  private watcher?: FSWatcher;
  private stamp?: string;
  private closed = false;

  constructor(private readonly directory: string) {}

  async start(): Promise<void> {
    if (this.closed || this.watcher) return;
    try {
      await mkdir(this.directory, { recursive: true });
      this.observe(await this.signature(this.directory));
    } catch { /* directory metadata provides a fallback when watching is unavailable. */ }
  }

  private observe(stamp: string | undefined): void {
    if (this.closed) return;
    if (stamp !== this.stamp) this.scan = true;
    this.stamp = stamp;
    const watcher = watch(this.directory, { persistent: false }, (_event, name) => {
      if (this.closed) return;
      if (name === null) this.scan = true;
      else if (name.endsWith(".json")) this.changed.add(name);
    });
    this.watcher = watcher;
    const detach = (): boolean => {
      if (this.watcher !== watcher) return false;
      this.watcher = undefined;
      this.scan = true;
      return true;
    };
    watcher.on("error", () => {
      if (detach()) watcher.close();
    });
    watcher.on("close", () => {
      detach();
    });
  }

  private flushScan(): boolean {
    if (!this.scan) return false;
    this.scan = false;
    for (const name of this.cache.keys()) this.changed.add(name);
    return true;
  }

  async all(): Promise<Map<string, { stamp?: string; value: unknown }>> {
    if (!this.closed) {
      const scanned = this.flushScan();
      const changed = new Set(this.changed);
      this.changed.clear();
      if (scanned) {
        for (const entry of await directoryEntries(this.directory)) {
          if (entry.isFile() && entry.name.endsWith(".json")) changed.add(entry.name);
        }
      }
      await Promise.all([...changed].map((name) => this.load(name)));
    }
    return this.cache;
  }

  async get(name: string): Promise<unknown> {
    if (!this.closed) {
      this.flushScan();
      const changed = this.changed.delete(name);
      if (!this.cache.has(name) || changed) await this.load(name);
    }
    return this.cache.get(name)?.value;
  }

  async remember(name: string, value: unknown): Promise<void> {
    const stamp = await this.signature(join(this.directory, name));
    this.cache.set(name, { stamp, value });
  }

  forget(name: string): void {
    this.cache.delete(name);
    this.changed.delete(name);
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    this.watcher = undefined;
  }

  private async signature(path: string): Promise<string | undefined> {
    const info = await stat(path, { bigint: true }).catch(() => undefined);
    if (!info || (!info.isDirectory() && !info.isFile())) return undefined;
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
  }

  private async read(path: string): Promise<unknown> {
    try { return JSON.parse(await readFile(path, "utf8")) as unknown; } catch { return undefined; }
  }

  private async load(name: string): Promise<void> {
    const path = join(this.directory, name);
    const stamp = await this.signature(path);
    const previous = this.cache.get(name);
    if (previous && previous.stamp === stamp) return;
    this.cache.set(name, { stamp, value: stamp === undefined ? undefined : await this.read(path) });
  }
}
