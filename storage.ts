import { mkdirSync, readFileSync, statSync, unlinkSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { atomicWriteFile, atomicWriteFileSync, isAlive } from "./fs.ts";

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;
const PRESENCE_LOCK_STALE_MS = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PresenceLock {
  claim(): boolean;
  release(): void;
}

const lockPid = (path: string): number | undefined => {
  try {
    const parsed = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const lockFresh = (path: string, staleMs: number): boolean => {
  try {
    return Date.now() - statSync(path).mtimeMs < staleMs;
  } catch {
    return false;
  }
};

export function createPresenceLock(lockPath: () => string, pid = process.pid): PresenceLock {
  let ownsLock = false;

  return {
    claim(): boolean {
      const path = lockPath();
      const owner = lockPid(path);
      if (owner === pid) {
        // Refreshing our own lock doubles as the liveness heartbeat other windows check.
        try { writeFileSync(path, String(pid), { mode: 0o600 }); } catch {}
        ownsLock = true;
        return true;
      }
      if (owner !== undefined && isAlive(owner) && lockFresh(path, PRESENCE_LOCK_STALE_MS)) {
        ownsLock = false;
        return false;
      }
      if (owner !== undefined) {
        try { unlinkSync(path); } catch {}
      }
      try {
        mkdirSync(dirname(path), { recursive: true });
        // Exclusive create is the claim; two processes cannot both win.
        writeFileSync(path, String(pid), { flag: "wx", mode: 0o600 });
      } catch {
        ownsLock = false;
        return false;
      }
      if (lockPid(path) !== pid) {
        ownsLock = false;
        return false;
      }
      ownsLock = true;
      return true;
    },
    release(): void {
      if (!ownsLock) return;
      ownsLock = false;
      if (lockPid(lockPath()) !== pid) return;
      try {
        unlinkSync(lockPath());
      } catch {}
    },
  };
}

/**
 * Serialize read-merge-write across processes with a pid lock file. The in-process mutation queue
 * only covers this process; every read-merge-write section needs the cross-process lock too.
 */
export async function withFileLock<T>(lockPath: string, run: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try { stale = Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS; } catch {}
      if (stale) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`, { cause: error });
      await sleep(5 + Math.random() * 15);
    }
  }
  try {
    return await run();
  } finally {
    await rm(lockPath, { force: true });
  }
}

/** Serialize in-process mutations targeting the same path through the host file mutation queue. */
export function withPathMutationQueue<T>(path: string, run: () => Promise<T>): Promise<T> {
  return withFileMutationQueue(path, run);
}

/** Read UTF-8 text, returning undefined only when the file does not exist. */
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

/** Parse stored JSON and keep it only when it passes the caller's validator; missing or corrupt files read as undefined. */
export async function readJsonFile<T>(path: string, validate: (value: unknown) => value is T): Promise<T | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return validate(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readJsonFileSync<T>(path: string, validate: (value: unknown) => value is T): T | undefined {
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
    watcher.on("error", () => {
      if (this.watcher !== watcher) return;
      this.watcher = undefined;
      this.scan = true;
      watcher.close();
    });
    watcher.on("close", () => {
      if (this.watcher === watcher) {
        this.watcher = undefined;
        this.scan = true;
      }
    });
  }

  async all(): Promise<Map<string, { stamp?: string; value: unknown }>> {
    if (!this.closed) {
      const changed = new Set(this.changed);
      this.changed.clear();
      if (this.scan) {
        this.scan = false;
        for (const name of this.cache.keys()) changed.add(name);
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
      if (this.scan) {
        this.scan = false;
        for (const cached of this.cache.keys()) this.changed.add(cached);
      }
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
    return info && !info.isDirectory() && !info.isFile() ? undefined
      : info && `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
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
