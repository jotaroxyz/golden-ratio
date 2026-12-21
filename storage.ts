import { readFileSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { atomicWriteFile, atomicWriteFileSync } from "./fs.ts";
import { lockToken, releaseLock, tryAcquireLock } from "./lock.ts";

export { withFileMutationQueue as withPathMutationQueue };

// A waiter outlives dead-owner lock recovery so a crashed holder's lock is reclaimed in one call.
const LOCK_WAIT_MS = 10_000;

/** Serialize read-merge-write across processes with a token lock file; the in-process queue only covers this process, so every read-merge-write section needs this lock too. */
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const token = lockToken();
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryAcquireLock(lockPath, token)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 15));
  }
  try {
    return await run();
  } finally {
    releaseLock(lockPath, token);
  }
}

function rethrowUnlessMissing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  throw error;
}

/** Read UTF-8 text for an authoritative document: only a missing file reads as undefined. */
export function readTextFile(path: string): Promise<string | undefined> {
  return readFile(path, "utf8").catch(rethrowUnlessMissing);
}

export function readTextFileSync(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    return rethrowUnlessMissing(error);
  }
}

function parseJson<T>(text: string, validate: (value: unknown) => value is T): T | undefined {
  const value: unknown = JSON.parse(text);
  return validate(value) ? value : undefined;
}

/** Authoritative JSON read: a missing file or invalid value is absent; unreadable files and malformed JSON throw instead of masquerading as missing state. */
export async function readJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  const text = await readTextFile(path);
  return text === undefined ? undefined : parseJson(text, validate);
}

/** Read a disposable cache/snapshot: any read, parse, or validation failure is a cache miss. */
export async function readCachedJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  try {
    return parseJson(await readFile(path, "utf8"), validate);
  } catch {
    return undefined;
  }
}

export function readCachedJsonFileSync<T>(path: string, validate: (value: unknown) => value is T): T | undefined {
  try {
    return parseJson(readFileSync(path, "utf8"), validate);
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

interface DirectoryEntry {
  stamp?: string;
  value: unknown;
}

/** JSON records watched by inode/mtime signature so repeated reads skip unchanged files. */
export class JsonDirectory {
  private readonly cache = new Map<string, DirectoryEntry>();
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
    } catch {
      /* directory metadata provides a fallback when watching is unavailable. */
    }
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
    watcher.on("close", detach);
  }

  private flushScan(): boolean {
    if (!this.scan) return false;
    this.scan = false;
    for (const name of this.cache.keys()) this.changed.add(name);
    return true;
  }

  async all(): Promise<Map<string, DirectoryEntry>> {
    if (this.closed) return this.cache;
    const scanned = this.flushScan();
    const changed = new Set(this.changed);
    this.changed.clear();
    if (scanned) {
      for (const entry of await readdir(this.directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && entry.name.endsWith(".json")) changed.add(entry.name);
      }
    }
    await Promise.all([...changed].map((name) => this.load(name)));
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
    this.cache.set(name, { stamp: await this.signature(join(this.directory, name)), value });
  }

  forget(name: string): void {
    for (const names of [this.cache, this.changed]) names.delete(name);
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    this.watcher = undefined;
  }

  private async signature(path: string): Promise<string | undefined> {
    const info = await stat(path, { bigint: true }).catch(() => undefined);
    if (!info?.isDirectory() && !info?.isFile()) return undefined;
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
  }

  private async load(name: string): Promise<void> {
    const path = join(this.directory, name);
    const stamp = await this.signature(path);
    if (this.cache.get(name)?.stamp === stamp) return;
    const value = stamp === undefined ? undefined : await readFile(path, "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined);
    this.cache.set(name, { stamp, value });
  }
}
