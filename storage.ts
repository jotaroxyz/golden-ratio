import { readFileSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { atomicWriteFile, atomicWriteFileSync } from "./fs.ts";
import { lockToken, releaseLockAsync, tryAcquireLockAsync } from "./lock.ts";

export { withFileMutationQueue as withPathMutationQueue };

// A waiter outlives dead-owner lock recovery so a crashed holder's lock is reclaimed in one call.
const LOCK_WAIT_MS = 10_000;
const RETRY_INITIAL_MS = 5;
const RETRY_MAX_MS = 200;
const LOAD_CONCURRENCY = 16;
const ensuredLockDirectories = new Set<string>();
const isCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;

async function ensureLockDirectory(directory: string): Promise<void> {
  if (ensuredLockDirectories.has(directory)) return;
  await mkdir(directory, { recursive: true });
  ensuredLockDirectories.add(directory);
}

/** Serialize read-merge-write across processes with a token lock file; the in-process queue only covers this process, so every read-merge-write section needs this lock too. */
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  const directory = dirname(lockPath);
  await ensureLockDirectory(directory);
  const token = lockToken();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let retryMs = RETRY_INITIAL_MS;
  for (;;) {
    try {
      if (await tryAcquireLockAsync(lockPath, token)) break;
    } catch (error) {
      if (isCode(error, "ENOENT") && ensuredLockDirectories.delete(directory)) {
        await ensureLockDirectory(directory);
        continue;
      }
      throw error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
    await new Promise((resolve) => setTimeout(resolve, retryMs * (0.75 + Math.random() * 0.5)));
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  }
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      await releaseLockAsync(lockPath, token);
    } catch {
      // Keep the critical-section failure; a failed release leaves ownership tracked for a later retry.
    }
    throw error;
  }
  await releaseLockAsync(lockPath, token);
  return result;
}

function rethrowUnlessMissing(error: unknown): undefined {
  if (isCode(error, "ENOENT")) return undefined;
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

/** Authoritative JSON contained valid syntax but failed the caller's schema. */
export class JsonValidationError extends Error {
  constructor(path: string) {
    super(`invalid JSON value in ${path}`);
    this.name = "JsonValidationError";
  }
}

function parseJson<T>(text: string, validate: (value: unknown) => value is T, path: string): T {
  const value: unknown = JSON.parse(text);
  if (!validate(value)) throw new JsonValidationError(path);
  return value;
}

/** Authoritative JSON read: only a missing file is undefined; unreadable files, malformed JSON, and schema-invalid values throw. */
export async function readJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  const text = await readTextFile(path);
  return text === undefined ? undefined : parseJson(text, validate, path);
}

/** Read a disposable cache/snapshot: any read, parse, or validation failure is a cache miss. */
export async function readCachedJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  try {
    return parseJson(await readFile(path, "utf8"), validate, path);
  } catch {
    return undefined;
  }
}

export function readCachedJsonFileSync<T>(path: string, validate: (value: unknown) => value is T): T | undefined {
  try {
    return parseJson(readFileSync(path, "utf8"), validate, path);
  } catch {
    return undefined;
  }
}

function serializeJson(value: unknown, indent?: number): string {
  const text: unknown = JSON.stringify(value, null, indent);
  if (typeof text !== "string") throw new TypeError("value is not JSON-serializable");
  return `${text}\n`;
}

/** Atomically write JSON with an optional indentation and a trailing newline. */
export async function writeJsonFile(path: string, value: unknown, indent?: number): Promise<void> {
  await atomicWriteFile(path, serializeJson(value, indent));
}

export function writeJsonFileSync(path: string, value: unknown): void {
  atomicWriteFileSync(path, serializeJson(value));
}

interface DirectoryEntry {
  stamp: string;
  value: unknown;
}

type StatOutcome = { readonly kind: "ok"; readonly stamp: string } | { readonly kind: "missing" } | { readonly kind: "error" };
type Listing = { readonly kind: "ok"; readonly names: ReadonlySet<string> } | { readonly kind: "error" };

async function statOutcome(path: string, want: "file" | "directory"): Promise<StatOutcome> {
  try {
    const info = await stat(path, { bigint: true });
    const matches = want === "file" ? info.isFile() : info.isDirectory();
    if (!matches) return { kind: "missing" };
    return { kind: "ok", stamp: `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}` };
  } catch (error) {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return { kind: "missing" };
    return { kind: "error" };
  }
}

/** JSON records watched by inode/mtime signature so repeated reads skip unchanged files. */
export class JsonDirectory {
  private readonly cache = new Map<string, DirectoryEntry>();
  private readonly dirty = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private dirDirty = true;
  private watcher?: FSWatcher;
  private lastDirectoryStamp?: string;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly directory: string) {}

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const run = this.queue.then(action);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private hasWatcher(): boolean {
    return this.watcher !== undefined;
  }

  private loadIsCurrent(name: string, revision: number): boolean {
    return !this.closed && (this.revisions.get(name) ?? 0) === revision;
  }

  private markDirty(name: string): void {
    this.revisions.set(name, (this.revisions.get(name) ?? 0) + 1);
    this.dirty.add(name);
  }

  private detachWatcher(watcher: FSWatcher): void {
    if (this.watcher !== watcher) return;
    this.watcher = undefined;
    this.dirDirty = true;
    try {
      watcher.close();
    } catch {}
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      if (this.isClosed() || this.hasWatcher()) return;
      try {
        await mkdir(this.directory, { recursive: true });
      } catch {}
      if (this.isClosed() || this.hasWatcher()) return;
      try {
        const watcher = watch(this.directory, { persistent: false }, (_event, name) => {
          if (this.isClosed() || this.watcher !== watcher) return;
          if (name === null) this.dirDirty = true;
          else if (name.endsWith(".json")) this.markDirty(name);
        });
        this.watcher = watcher;
        watcher.on("error", () => this.detachWatcher(watcher));
        watcher.on("close", () => this.detachWatcher(watcher));
      } catch {
        /* watching unavailable; all() revalidates entries directly. */
      }
    });
  }

  private async probeWithoutWatcher(): Promise<void> {
    if (this.hasWatcher() || this.isClosed()) return;
    const directoryStat = await statOutcome(this.directory, "directory");
    if (this.isClosed()) return;
    if (directoryStat.kind === "ok") {
      if (this.lastDirectoryStamp !== directoryStat.stamp) {
        this.lastDirectoryStamp = directoryStat.stamp;
        this.dirDirty = true;
      }
    } else if (directoryStat.kind === "missing") {
      this.lastDirectoryStamp = undefined;
      this.dirDirty = true;
    }
    const names = new Set([...this.cache.keys(), ...this.dirty]);
    await Promise.all([...names].map(async (name) => {
      const outcome = await statOutcome(join(this.directory, name), "file");
      if (this.closed) return;
      if (outcome.kind === "missing") {
        if (this.cache.has(name)) this.markDirty(name);
      } else if (outcome.kind === "ok" && this.cache.get(name)?.stamp !== outcome.stamp) {
        this.markDirty(name);
      }
    }));
  }

  private async listJsonNames(): Promise<Listing> {
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      const names = new Set<string>();
      for (const entry of entries) if (entry.isFile() && entry.name.endsWith(".json")) names.add(entry.name);
      return { kind: "ok", names };
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return { kind: "ok", names: new Set() };
      return { kind: "error" };
    }
  }

  private async loadNames(names: Iterable<string>): Promise<void> {
    const list = [...names];
    for (let index = 0; index < list.length; index += LOAD_CONCURRENCY) {
      await Promise.all(list.slice(index, index + LOAD_CONCURRENCY).map((name) => this.load(name)));
    }
  }

  all(): Promise<Map<string, DirectoryEntry>> {
    return this.enqueue(async () => {
      if (this.isClosed()) return new Map<string, DirectoryEntry>();
      await this.probeWithoutWatcher();
      if (this.isClosed()) return new Map<string, DirectoryEntry>();
      const targets = new Set(this.dirty);
      this.dirty.clear();
      if (this.dirDirty) {
        const listed = await this.listJsonNames();
        if (this.isClosed()) return new Map<string, DirectoryEntry>();
        if (listed.kind === "ok") {
          this.dirDirty = false;
          for (const name of listed.names) targets.add(name);
          for (const name of [...this.cache.keys()]) if (!listed.names.has(name)) this.cache.delete(name);
        }
      }
      await this.loadNames(targets);
      return new Map(this.cache);
    });
  }

  get(name: string): Promise<unknown> {
    return this.enqueue(async () => {
      if (this.isClosed()) return undefined;
      if (!this.cache.has(name) || this.dirty.has(name) || !this.hasWatcher()) await this.load(name);
      return this.cache.get(name)?.value;
    });
  }

  /** Cache the value just written, but verify it against disk so a failed write or competing writer cannot poison the cache. */
  remember(name: string, _value: unknown): Promise<void> {
    return this.enqueue(async () => {
      if (this.isClosed()) return;
      this.revisions.set(name, (this.revisions.get(name) ?? 0) + 1);
      this.dirty.delete(name);
      await this.load(name, true);
    });
  }

  forget(name: string): void {
    this.revisions.set(name, (this.revisions.get(name) ?? 0) + 1);
    this.cache.delete(name);
    this.dirty.delete(name);
  }

  close(): void {
    this.closed = true;
    const watcher = this.watcher;
    this.watcher = undefined;
    try {
      watcher?.close();
    } catch {}
    this.cache.clear();
    this.dirty.clear();
    this.dirDirty = false;
  }

  private async load(name: string, force = false): Promise<void> {
    if (this.isClosed()) return;
    const revision = this.revisions.get(name) ?? 0;
    const path = join(this.directory, name);
    const outcome = await statOutcome(path, "file");
    if (!this.loadIsCurrent(name, revision)) return;
    if (outcome.kind === "missing") {
      this.cache.delete(name);
      this.dirty.delete(name);
      return;
    }
    if (outcome.kind === "error") {
      this.dirty.add(name);
      return;
    }
    const existing = this.cache.get(name);
    if (!force && existing?.stamp === outcome.stamp) {
      this.dirty.delete(name);
      return;
    }
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!this.loadIsCurrent(name, revision)) return;
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR") || isCode(error, "EISDIR")) {
        this.cache.delete(name);
        this.dirty.delete(name);
      } else {
        this.dirty.add(name);
      }
      return;
    }
    if (!this.loadIsCurrent(name, revision)) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    this.cache.set(name, { stamp: outcome.stamp, value });
    this.dirty.delete(name);
  }
}
