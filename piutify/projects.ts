import { randomUUID, createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import { getAgentDir, withFileMutationQueue, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dataDir } from "../config.ts";
import { atomicWriteFile, isAlive } from "../fs.ts";
import { projectKey } from "../paths.ts";
import { isRecord } from "../util.ts";

export interface SidebarSession {
  id: string;
  cwd: string;
  name: string;
  file?: string;
  state: "running" | "done" | "failed";
  updatedAt: number;
  completion?: string;
}

export interface SidebarProject {
  cwd: string;
  file?: string;
  updatedAt: number;
  sessions: SidebarSession[];
}

type State = SidebarSession["state"];
type Project = Omit<SidebarProject, "sessions">;
interface Session extends Project {
  id: string;
  name: string;
  pid: number;
  owner: string;
  running?: string;
  result?: { state: "done" | "failed"; completion: string; updatedAt: number };
}

const RESULT_TTL = 30_000;
const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const cwd = (value: unknown): value is string => text(value) && (value.startsWith("/") || win32.isAbsolute(value));

function project(value: unknown): value is Project & Record<string, unknown> {
  return isRecord(value) && cwd(value.cwd) && timestamp(value.updatedAt) && (value.file === undefined || text(value.file));
}

function session(value: unknown): value is Session {
  if (!isRecord(value) || !project(value) || !text(value.id) || typeof value.name !== "string" || !text(value.owner)
    || typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0 || value.pid > 0x7fffffff
    || !value.id.startsWith(`${value.pid}:`) || value.id.length <= `${value.pid}:`.length
    || (value.running !== undefined && !text(value.running))) return false;
  const result = value.result;
  return result === undefined || (isRecord(result) && (result.state === "done" || result.state === "failed")
    && text(result.completion) && timestamp(result.updatedAt));
}

async function json(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")) as unknown; } catch { return undefined; }
}

const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

const atomic = (path: string, value: unknown): Promise<void> => atomicWriteFile(path, JSON.stringify(value) + "\n");

async function historical(directory: string): Promise<Project | undefined> {
  let newest: { file: string; updatedAt: number } | undefined;
  for (const entry of await entries(directory)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const file = join(directory, entry.name);
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() && (!newest || info.mtimeMs > newest.updatedAt
      || (info.mtimeMs === newest.updatedAt && file > newest.file))) newest = { file, updatedAt: info.mtimeMs };
  }
  if (!newest) return undefined;
  try {
    const handle = await open(newest.file, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = buffer.toString("utf8", 0, bytesRead);
      const end = header.indexOf("\n");
      if (end < 0 && bytesRead === buffer.length) return undefined;
      const value: unknown = JSON.parse(end < 0 ? header : header.slice(0, end));
      if (isRecord(value) && value.type === "session" && text(value.id) && cwd(value.cwd)
        && text(value.timestamp) && Number.isFinite(Date.parse(value.timestamp))) return { ...newest, cwd: value.cwd };
    } finally { await handle.close(); }
  } catch { /* incomplete or inaccessible history is optional. */ }
  return undefined;
}

class JsonDirectory {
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

  async all() {
    if (!this.closed) {
      const changed = new Set(this.changed);
      this.changed.clear();
      if (this.scan) {
        this.scan = false;
        for (const name of this.cache.keys()) changed.add(name);
        for (const entry of await entries(this.directory)) {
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

  private async load(name: string): Promise<void> {
    const path = join(this.directory, name);
    const stamp = await this.signature(path);
    const previous = this.cache.get(name);
    if (previous && previous.stamp === stamp) return;
    this.cache.set(name, { stamp, value: stamp === undefined ? undefined : await json(path) });
  }
}

export class SidebarProjects {
  private readonly owner = randomUUID();
  private readonly records: JsonDirectory;
  private readonly acks: JsonDirectory;
  private readonly sessions = new Map<string, Session>();
  private readonly projects = new Map<string, Project>();
  private readonly directories = new Set<string>();
  private readonly acknowledged = new Map<string, number>();
  private readonly historyRoot = join(getAgentDir(), "sessions");
  private readonly childrenRoot = projectKey(join(dataDir(), "subagents"));
  private current?: string;
  private bootstrapped = false;
  private lastPruned = 0;
  private closed = false;
  private closing?: Promise<void>;

  constructor(private readonly root = join(dataDir(), "piutify")) {
    this.records = new JsonDirectory(join(root, "sessions"));
    this.acks = new JsonDirectory(join(root, "acks"));
  }

  enter(ctx: ExtensionContext): Promise<void> { return this.change(undefined, ctx, true); }

  update(state: State | undefined, ctx: ExtensionContext): Promise<void> { return this.change(state, ctx, false); }

  private change(state: State | undefined, ctx: ExtensionContext, entering: boolean): Promise<void> {
    if (this.closed) return Promise.resolve();
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    const metadata = {
      id: `${process.pid}:${sessionId}`, cwd: ctx.cwd, name: manager.getSessionName() || sessionId,
      file: manager.getSessionFile(), updatedAt: Date.now(),
    };
    const directory = manager.getSessionDir();
    return this.queue(async () => {
      await this.records.start();
      if (directory) this.directories.add(directory);
      if (this.current && this.current !== metadata.id) await this.stop(this.current);
      const previous = await this.owned(metadata.id);
      if (previous && previous.owner !== this.owner && this.sessions.has(metadata.id)) return;
      const record: Session = {
        ...metadata, pid: process.pid, owner: this.owner,
        updatedAt: Math.max(metadata.updatedAt, (previous?.updatedAt ?? 0) + 1),
        running: previous?.owner === this.owner ? previous.running : undefined, result: previous?.result,
      };
      if (state === "running") record.running ??= randomUUID();
      else if (!entering) {
        record.running = undefined;
        if (state) record.result = { state, completion: randomUUID(), updatedAt: record.updatedAt };
      }
      this.current = record.id;
      await this.save(record);
    });
  }

  read(): Promise<SidebarProject[]> {
    return this.queue(async () => {
      await Promise.all([this.records.start(), this.acks.start()]);
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        await this.bootstrap();
      }
      const records = new Map<string, Session>();
      for (const [name, { value }] of await this.records.all()) {
        if (session(value) && name === `${hash(value.id)}.json`) records.set(value.id, value);
      }
      for (const [id, local] of this.sessions) {
        const stored = records.get(id);
        if (!stored || (stored.owner === this.owner && local.updatedAt >= stored.updatedAt)) records.set(id, local);
      }
      const projects = new Map<string, SidebarProject>();
      const add = (metadata: Project) => {
        const id = projectKey(metadata.cwd);
        const previous = projects.get(id);
        if (!previous) projects.set(id, { ...metadata, sessions: [] });
        else if (metadata.updatedAt >= previous.updatedAt) Object.assign(previous, metadata, { file: metadata.file ?? previous.file });
        return projects.get(id)!;
      };
      for (const metadata of this.projects.values()) add(metadata);
      const now = Date.now();
      await this.prune(now);
      for (const record of records.values()) {
        const current = await this.recover(record);
        if (!current.running && now - current.updatedAt > STALE_RECORD_MS && !this.sessions.has(current.id)) {
          await rm(this.path(current.id), { force: true }).catch(() => {});
          this.records.forget(`${hash(current.id)}.json`);
          continue;
        }
        const target = add({ cwd: current.cwd, file: current.file, updatedAt: current.updatedAt });
        const base = { id: current.id, cwd: current.cwd, name: current.name, file: current.file };
        if (current.running) target.sessions.push({ ...base, state: "running", updatedAt: current.updatedAt });
        else if (current.result && now - current.result.updatedAt < RESULT_TTL && !await this.isViewed(current.id, current.result.completion)) {
          target.sessions.push({
            ...base, state: current.result.state, completion: current.result.completion, updatedAt: current.result.updatedAt,
          });
        }
      }
      const result = [...projects.values()].sort((a, b) => b.updatedAt - a.updatedAt || projectKey(a.cwd).localeCompare(projectKey(b.cwd)));
      for (const item of result) item.sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return result.filter((item, index) => index < 6 || item.sessions.length > 0);
    });
  }

  viewed(value: SidebarSession): Promise<void> {
    const { id, completion, state } = value;
    if (state === "running" || !completion) return Promise.resolve();
    return this.queue(async () => {
      const marker = this.marker(id, completion);
      this.acknowledged.set(marker, Date.now());
      await atomic(join(this.root, "acks", marker), { id, completion });
      await this.acks.remember(marker, { id, completion });
    });
  }

  close(): Promise<void> {
    this.closed = true;
    this.records.close();
    this.acks.close();
    return this.closing ??= this.queue(async () => { if (this.current) await this.stop(this.current); });
  }

  private queue<T>(action: () => Promise<T>): Promise<T> {
    // the host queue survives extension reloads; no old context is retained by queued work.
    return withFileMutationQueue(join(this.root, "sessions"), action);
  }

  private path(id: string): string { return join(this.root, "sessions", `${hash(id)}.json`); }
  private marker(id: string, completion: string): string { return `${hash(`${id}\0${completion}`)}.json`; }

  private async owned(id: string): Promise<Session | undefined> {
    const value = await json(this.path(id));
    const local = this.sessions.get(id);
    if (!session(value)) return local;
    return local && value.owner === this.owner && local.updatedAt > value.updatedAt ? local : value;
  }

  private async save(value: Session): Promise<void> {
    this.sessions.set(value.id, value);
    await atomic(this.path(value.id), value);
    await this.records.remember(`${hash(value.id)}.json`, value);
  }

  private async stop(id: string): Promise<void> {
    const record = await this.owned(id);
    if (record?.owner === this.owner && record.running) await this.save({ ...record, running: undefined });
  }

  private async isViewed(id: string, completion: string): Promise<boolean> {
    const marker = this.marker(id, completion);
    if (this.acknowledged.has(marker)) return true;
    const value = await this.acks.get(marker);
    return isRecord(value) && value.id === id && value.completion === completion;
  }

  private async prune(now: number): Promise<void> {
    if (now - this.lastPruned < PRUNE_INTERVAL_MS) return;
    this.lastPruned = now;
    for (const [marker, at] of this.acknowledged) {
      if (now - at > STALE_RECORD_MS) this.acknowledged.delete(marker);
    }
    const directory = join(this.root, "acks");
    for (const entry of await entries(directory)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = join(directory, entry.name);
      const info = await stat(file).catch(() => undefined);
      if (!info || now - info.mtimeMs <= STALE_RECORD_MS) continue;
      await rm(file, { force: true }).catch(() => {});
      this.acks.forget(entry.name);
    }
  }

  private async recover(record: Session): Promise<Session> {
    if (!record.running || isAlive(record.pid)) return record;
    // recheck after the pid has died: it may have persisted a completion before exiting.
    const value = await json(this.path(record.id));
    const latest = session(value) ? value : record;
    if (!latest.running || isAlive(latest.pid)) {
      await this.records.remember(`${hash(latest.id)}.json`, latest);
      return latest;
    }
    const failed: Session = {
      ...latest, running: undefined,
      result: { state: "failed", completion: `failed:${latest.running}`, updatedAt: Date.now() },
    };
    await atomic(this.path(failed.id), failed).catch(() => {});
    await this.records.remember(`${hash(failed.id)}.json`, failed);
    return failed;
  }

  private remember(metadata: Project): boolean {
    const id = projectKey(metadata.cwd);
    const previous = this.projects.get(id);
    if (previous && previous.updatedAt >= metadata.updatedAt) return false;
    this.projects.set(id, metadata);
    return true;
  }

  private async bootstrap(): Promise<void> {
    for (const entry of await entries(join(this.root, "projects"))) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const value = await json(join(this.root, "projects", entry.name));
      if (project(value)) this.remember({ cwd: value.cwd, file: value.file, updatedAt: value.updatedAt });
    }
    const directories = new Map<string, string>();
    for (const entry of await entries(this.historyRoot)) {
      if (entry.isDirectory()) {
        const directory = join(this.historyRoot, entry.name);
        directories.set(projectKey(directory), directory);
      }
    }
    for (const directory of this.directories) directories.set(projectKey(directory), directory);
    for (const [id, directory] of directories) {
      if (id === this.childrenRoot || id.startsWith(`${this.childrenRoot}/`)) continue;
      const metadata = await historical(directory);
      if (metadata && this.remember(metadata)) {
        await atomic(join(this.root, "projects", `${hash(projectKey(metadata.cwd))}.json`), metadata).catch(() => {});
      }
    }
  }
}
