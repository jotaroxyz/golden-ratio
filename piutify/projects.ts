import {createHash, randomUUID} from "node:crypto";
import {open, readdir, rm, stat} from "node:fs/promises";
import {join, win32} from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {isAlive} from "../fs.ts";
import {sessionBufferHeader} from "../session.ts";
import {mapConcurrent as mapLimited} from "../flex/sessions.ts";
import {dataDir, hostSessionsDir, projectKey, subagentSessionsDir} from "../paths.ts";
import {JsonDirectory, readCachedJsonFile, readJsonFile, withPathMutationQueue, writeJsonFile} from "../storage.ts";
import {isRecord} from "../util.ts";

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

type SidebarState = SidebarSession["state"];
type ProjectMetadata = Pick<SidebarProject, "cwd" | "file" | "updatedAt">;
type SessionResult = Pick<SidebarSession, "updatedAt"> & { state: "done" | "failed"; completion: string };

interface SessionRecord extends ProjectMetadata {
  id: string;
  name: string;
  pid: number;
  owner: string;
  running?: string;
  result?: SessionResult;
}

interface HistoricFile { file: string; updatedAt: number }

const RESULT_TTL = 30_000;
const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const recordName = (id: string): string => `${hash(id)}.json`;
const ackName = (id: string, completion: string): string => `${hash(`${id}\0${completion}`)}.json`;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const directoryPath = (value: unknown): value is string => text(value) && (value.startsWith("/") || win32.isAbsolute(value));
const positivePid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
const isProjectMetadata = (value: unknown): value is ProjectMetadata & Record<string, unknown> =>
  isRecord(value) && directoryPath(value.cwd) && timestamp(value.updatedAt) && (value.file === undefined || text(value.file));
const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!isRecord(value) || !isProjectMetadata(value)) return false;
  const result = value.result;
  return text(value.id) && typeof value.name === "string" && text(value.owner) && positivePid(value.pid)
    && value.id.startsWith(`${value.pid}:`) && value.id.length > `${value.pid}:`.length
    && (value.running === undefined || text(value.running))
    && (result === undefined || (isRecord(result)
      && (result.state === "done" || result.state === "failed") && text(result.completion) && timestamp(result.updatedAt)));
}

async function historical(directory: string): Promise<ProjectMetadata | undefined> {
  const files = (await entries(directory)).filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map((entry) => join(directory, entry.name));
  const stats = await mapLimited(files, 16, (file) => stat(file).then((info) => info.isFile() ? { file, updatedAt: info.mtimeMs } : undefined, () => undefined));
  const newest = stats.reduce<HistoricFile | undefined>((best, candidate) =>
    candidate && (!best || candidate.updatedAt > best.updatedAt || (candidate.updatedAt === best.updatedAt && candidate.file > best.file)) ? candidate : best, undefined);
  if (!newest) return undefined;
  const handle = await open(newest.file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const { header } = sessionBufferHeader(buffer.subarray(0, bytesRead));
    return header && text(header.id) && directoryPath(header.cwd) && text(header.timestamp) && Number.isFinite(Date.parse(header.timestamp))
      ? { ...newest, cwd: header.cwd }
      : undefined;
  } catch {
    /* incomplete or inaccessible history is optional. */
    return undefined;
  } finally {
    await handle.close();
  }
}

function ownedRecord(path: string, owner: string, local: SessionRecord | undefined): Promise<SessionRecord | undefined> {
  // An unreadable record cannot beat the state this process still holds in memory.
  return readJsonFile(path, isSessionRecord).then(
    (value) => value && (!local || value.owner !== owner || local.updatedAt <= value.updatedAt) ? value : local,
    () => local,
  );
}

const sidebarSession = (record: SessionRecord, state: SidebarState, updatedAt: number, completion?: string): SidebarSession => ({
  id: record.id,
  cwd: record.cwd,
  name: record.name,
  file: record.file,
  state,
  updatedAt,
  ...(completion ? { completion } : {}),
});

export class SidebarProjects {
  private owner = "";
  private records!: JsonDirectory;
  private acks!: JsonDirectory;
  private sessions = new Map<string, SessionRecord>();
  private lastPruned = 0;
  private readonly projects = new Map<string, ProjectMetadata>();
  private readonly directories = new Set<string>();
  private readonly historyRoot = hostSessionsDir();
  private readonly childrenRoot = projectKey(subagentSessionsDir());
  private current?: string;
  private bootstrapped = false;
  private closing?: Promise<void>;

  constructor(private readonly root = join(dataDir(), "piutify")) {
    this.open();
  }

  private open(): void {
    Object.assign(this, {
      owner: randomUUID(),
      records: new JsonDirectory(join(this.root, "sessions")),
      acks: new JsonDirectory(join(this.root, "acks")),
      sessions: new Map(),
      lastPruned: 0,
    });
  }

  /** Reopen a closed project store for a new session on the same extension runtime. */
  reopen(): void {
    if (!this.closing) return;
    Object.assign(this, { closing: undefined, current: undefined });
    this.open();
  }

  enter = (ctx: ExtensionContext): Promise<void> => this.change(undefined, ctx, true);

  update = (state: SidebarState | undefined, ctx: ExtensionContext): Promise<void> => this.change(state, ctx, false);

  private change(state: SidebarState | undefined, ctx: ExtensionContext, entering: boolean): Promise<void> {
    if (this.closing) return Promise.resolve();
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    const directory = manager.getSessionDir();
    const metadata: ProjectMetadata = {
      cwd: ctx.cwd,
      file: manager.getSessionFile(),
      updatedAt: Date.now(),
    };
    const id = `${process.pid}:${sessionId}`;
    const name = manager.getSessionName() || sessionId;
    return this.queue(async () => {
      await this.records.start();
      if (directory) this.directories.add(directory);
      if (this.current && this.current !== id) await this.release(this.current, this.owner, this.sessions, this.records);
      const previous = await ownedRecord(this.path(id), this.owner, this.sessions.get(id));
      if (previous && previous.owner !== this.owner && this.sessions.has(id)) return;
      const record: SessionRecord = {
        ...metadata,
        id,
        name,
        pid: process.pid,
        owner: this.owner,
        updatedAt: Math.max(metadata.updatedAt, (previous?.updatedAt ?? 0) + 1),
        running: previous?.owner === this.owner ? previous.running : undefined,
        result: previous?.result,
      };
      if (state === "running") record.running ??= randomUUID();
      else if (!entering) {
        Object.assign(record, {
          running: undefined,
          ...(state ? { result: { state, completion: randomUUID(), updatedAt: record.updatedAt } } : {}),
        });
      }
      this.current = id;
      await this.save(record);
    });
  }

  read(): Promise<SidebarProject[]> {
    return this.queue(async () => {
      await Promise.all([this.records.start(), this.acks.start()]);
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        await this.bootstrapHistory();
      }
      const records = new Map<string, SessionRecord>();
      for (const [name, { value }] of await this.records.all()) if (isSessionRecord(value) && name === recordName(value.id)) records.set(value.id, value);
      for (const [id, local] of this.sessions) {
        const stored = records.get(id);
        if (!stored || (stored.owner === this.owner && local.updatedAt >= stored.updatedAt)) records.set(id, local);
      }
      const projects = new Map<string, SidebarProject>();
      const add = (metadata: ProjectMetadata): SidebarProject => {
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
        if (await this.expireStale(current, now)) continue;
        const target = add({ cwd: current.cwd, file: current.file, updatedAt: current.updatedAt });
        if (current.running) target.sessions.push(sidebarSession(current, "running", current.updatedAt));
        else if (current.result && now - current.result.updatedAt < RESULT_TTL && !await this.isViewed(current.id, current.result.completion))
          target.sessions.push(sidebarSession(current, current.result.state, current.result.updatedAt, current.result.completion));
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
      const marker = ackName(id, completion);
      await writeJsonFile(join(this.root, "acks", marker), { id, completion });
      await this.acks.remember(marker, { id, completion });
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const { records, current: session, owner, sessions } = this;
    records.close();
    this.acks.close();
    this.closing = this.queue(async () => { if (session) await this.release(session, owner, sessions, records); });
    return this.closing;
  }

  private readonly path = (id: string): string => join(this.root, "sessions", recordName(id));

  private async save(value: SessionRecord, records = this.records, sessions = this.sessions): Promise<void> {
    sessions.set(value.id, value);
    await writeJsonFile(this.path(value.id), value);
    await records.remember(recordName(value.id), value);
  }

  private async release(id: string, owner: string, sessions: Map<string, SessionRecord>, records: JsonDirectory): Promise<void> {
    const record = await ownedRecord(this.path(id), owner, sessions.get(id));
    if (record?.owner === owner && record.running) await this.save({ ...record, running: undefined }, records, sessions);
  }

  private async isViewed(id: string, completion: string): Promise<boolean> {
    const value = await this.acks.get(ackName(id, completion));
    return isRecord(value) && value.id === id && value.completion === completion;
  }

  private async prune(now: number): Promise<void> {
    if (now - this.lastPruned < PRUNE_INTERVAL_MS) return;
    this.lastPruned = now;
    const directory = join(this.root, "acks");
    for (const entry of (await entries(directory)).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))) {
      const file = join(directory, entry.name);
      const info = await stat(file).catch(() => undefined);
      if (info && now - info.mtimeMs > STALE_RECORD_MS) {
        await rm(file, { force: true }).catch(() => {});
        this.acks.forget(entry.name);
      }
    }
  }

  private async recover(record: SessionRecord): Promise<SessionRecord> {
    if (!record.running || isAlive(record.pid)) return record;
    // recheck after the pid has died: it may have persisted a completion before exiting.
    const latest = await readJsonFile(this.path(record.id), isSessionRecord).catch(() => record) ?? record;
    if (!latest.running || isAlive(latest.pid)) {
      await this.records.remember(recordName(latest.id), latest);
      return latest;
    }
    const failed: SessionRecord = {
      ...latest,
      running: undefined,
      result: { state: "failed", completion: `failed:${latest.running}`, updatedAt: Date.now() },
    };
    await writeJsonFile(this.path(failed.id), failed).catch(() => {});
    await this.records.remember(recordName(failed.id), failed);
    return failed;
  }

  private async expireStale(record: SessionRecord, now: number): Promise<boolean> {
    if (record.running || now - record.updatedAt <= STALE_RECORD_MS || this.sessions.has(record.id)) return false;
    await rm(this.path(record.id), { force: true }).catch(() => {});
    this.records.forget(recordName(record.id));
    return true;
  }

  private async bootstrapHistory(): Promise<void> {
    const metadata = await mapLimited((await entries(join(this.root, "projects"))).filter((entry) => entry.isFile() && entry.name.endsWith(".json")), 16, (entry) =>
      readCachedJsonFile(join(this.root, "projects", entry.name), isProjectMetadata));
    for (const value of metadata) if (value) this.rememberMetadata(value);
    const directories = new Map((await entries(this.historyRoot)).filter((entry) => entry.isDirectory()).map((entry) =>
      [projectKey(join(this.historyRoot, entry.name)), join(this.historyRoot, entry.name)] as const));
    for (const directory of this.directories) directories.set(projectKey(directory), directory);
    const discovered = [...directories].filter(([id]) => id !== this.childrenRoot && !id.startsWith(`${this.childrenRoot}/`));
    for (const value of await mapLimited(discovered, 8, async ([, directory]) => historical(directory))) {
      if (value && this.rememberMetadata(value)) await writeJsonFile(join(this.root, "projects", `${hash(projectKey(value.cwd))}.json`), value).catch(() => {});
    }
  }

  private rememberMetadata(metadata: ProjectMetadata): boolean {
    const id = projectKey(metadata.cwd);
    const previous = this.projects.get(id);
    if (previous && previous.updatedAt >= metadata.updatedAt) return false;
    this.projects.set(id, { cwd: metadata.cwd, file: metadata.file, updatedAt: metadata.updatedAt });
    return true;
  }

  private readonly queue = <T>(action: () => Promise<T>): Promise<T> =>
    withPathMutationQueue(join(this.root, "sessions"), action); // the host queue survives extension reloads; no old context is retained by queued work.
}
