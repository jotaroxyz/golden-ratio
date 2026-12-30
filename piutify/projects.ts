import {createHash, randomUUID} from "node:crypto";
import {open, readdir, rm, stat} from "node:fs/promises";
import {join, win32} from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {isAlive, processIdentity, processState} from "../fs.ts";
import {sessionBufferHeader} from "../session.ts";
import {mapConcurrent as mapLimited} from "../flex/sessions.ts";
import {dataDir, hostSessionsDir, projectKey, subagentSessionsDir} from "../paths.ts";
import {JsonDirectory, readCachedJsonFile, readJsonFile, withFileLock, withPathMutationQueue, writeJsonFile} from "../storage.ts";
import {isRecord} from "../util.ts";

export interface SidebarSession {
  id: string;
  cwd: string;
  name: string;
  file?: string;
  child?: true;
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
  identity?: string;
  running?: string;
  result?: SessionResult;
  child?: true;
}

interface HistoricFile { file: string; updatedAt: number }

interface AckCheck { id: string; completion: string; viewed: boolean }
interface RunningCheck { pid: number; identity?: string; updatedAt: number }
interface SidebarSnapshot { rows: SidebarProject[]; nextExpiry: number; ackChecks: AckCheck[]; running: RunningCheck[] }

const RESULT_TTL = 30_000;
const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const MAX_PROJECT_METADATA = 64;
const MAX_FUTURE_SKEW_MS = 50;
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const recordName = (id: string): string => `${hash(id)}.json`;
const ackName = (id: string, completion: string): string => `${hash(`${id}\0${completion}`)}.json`;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const directoryPath = (value: unknown): value is string => text(value) && (value.startsWith("/") || win32.isAbsolute(value));
const positivePid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
const clampTimestamp = (value: number, now: number): number => Math.min(value, now);
const isFuture = (value: number, now: number): boolean => value > now + MAX_FUTURE_SKEW_MS;
const sortTimestamp = (value: number, now: number): number => isFuture(value, now) ? 0 : value;
const isProjectMetadata = (value: unknown): value is ProjectMetadata & Record<string, unknown> =>
  isRecord(value) && directoryPath(value.cwd) && timestamp(value.updatedAt) && (value.file === undefined || text(value.file));
const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

function isAcknowledge(value: unknown): value is { id: string; completion: string } & Record<string, unknown> {
  return isRecord(value) && text(value.id) && text(value.completion);
}

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!isRecord(value) || !isProjectMetadata(value)) return false;
  const result = value.result;
  return text(value.id) && typeof value.name === "string" && text(value.owner) && positivePid(value.pid)
    && value.id.startsWith(`${value.pid}:`) && value.id.length > `${value.pid}:`.length
    && (value.identity === undefined || text(value.identity))
    && (value.running === undefined || text(value.running))
    && (value.child === undefined || value.child === true)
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

const cloneRows = (rows: SidebarProject[]): SidebarProject[] =>
  rows.map((project) => ({ ...project, sessions: project.sessions.map((session) => ({ ...session })) }));

function processAlive(pid: number, identity: string | undefined, updatedAt: number, now: number): boolean {
  if (identity === undefined) return isAlive(pid);
  const state = processState(pid, identity);
  if (state === "alive") return true;
  if (state === "dead") return false;
  // A foreign namespace cannot be probed locally; keep the record while its heartbeat lease is fresh.
  return now - clampTimestamp(updatedAt, now) <= STALE_RECORD_MS;
}

const sidebarSession = (record: SessionRecord, state: SidebarState, updatedAt: number, completion?: string): SidebarSession => ({
  id: record.id,
  cwd: record.cwd,
  name: record.name,
  file: record.file,
  ...(record.child ? { child: true } : {}),
  state,
  updatedAt,
  ...(completion ? { completion } : {}),
});

export interface SidebarChildOptions {
  parentId: string;
  childId: string;
  cwd: string;
  name: string;
  file?: string;
}

/** Publish one delegated child run in the shared sidebar store; the run's owner fences late updates. */
export function trackSidebarChild(child: SidebarChildOptions): (state: SidebarState | undefined) => Promise<void> {
  const owner = randomUUID();
  const id = `${process.pid}:subagent:${child.parentId}:${child.childId}`;
  const path = join(dataDir(), "piutify", "sessions", recordName(id));
  const lockPath = `${path}.lock`;
  let tail: Promise<void> = Promise.resolve();
  return (state) => {
    const run = tail.then(() => withFileLock(lockPath, async () => {
      const previous = await readJsonFile(path, isSessionRecord).catch(() => undefined);
      if (state !== "running" && previous?.owner !== owner) return;
      if (state === undefined) {
        await rm(path, { force: true });
        return;
      }
      const updatedAt = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
      const record: SessionRecord = {
        id, name: child.name, cwd: child.cwd, file: child.file,
        pid: process.pid, owner, identity: processIdentity(), child: true, updatedAt,
        ...(state === "running" ? { running: randomUUID() }
          : { result: { state, completion: randomUUID(), updatedAt } }),
      };
      await writeJsonFile(path, record);
    }));
    tail = run.then(() => undefined, () => undefined);
    return run.catch(() => undefined);
  };
}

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
  private readonly validatedRecords = new WeakMap<object, SessionRecord | null>();
  private observedRecords = new Map<string, unknown>();
  private currentRecords = new Map<string, SessionRecord>();
  private cached?: SidebarSnapshot;
  private lastSnapshotKey = "";
  private snapshotRevision = 0;
  private invalidated = true;
  private current?: string;
  private bootstrapped = false;
  private closing?: Promise<void>;

  constructor(private readonly root = join(dataDir(), "piutify")) {
    this.open();
  }

  get revision(): number { return this.snapshotRevision; }

  private open(preservePrune = false): void {
    Object.assign(this, {
      owner: randomUUID(),
      records: new JsonDirectory(join(this.root, "sessions")),
      acks: new JsonDirectory(join(this.root, "acks")),
      sessions: new Map(),
      lastPruned: preservePrune ? this.lastPruned : 0,
      observedRecords: new Map(),
      currentRecords: new Map(),
      cached: undefined,
      invalidated: true,
    });
  }

  /** Reopen a closed project store for a new session on the same extension runtime. */
  reopen(): void {
    if (!this.closing) return;
    Object.assign(this, { closing: undefined, current: undefined });
    this.open(true);
  }

  enter = (ctx: ExtensionContext): Promise<void> => this.change(undefined, ctx, true);

  update = (state: SidebarState | undefined, ctx: ExtensionContext): Promise<void> => this.change(state, ctx, false);

  /** Update only the display name of the owned session record, preserving its lifecycle state. */
  rename = (ctx: ExtensionContext): Promise<void> => {
    if (this.closing) return Promise.resolve();
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    const directory = manager.getSessionDir();
    const id = `${process.pid}:${sessionId}`;
    const name = manager.getSessionName() || sessionId;
    const now = Date.now();
    return this.queue(async () => {
      await this.records.start();
      if (directory) this.directories.add(directory);
      const lock = { entered: false };
      try {
        await withFileLock(this.lockPath(id), async () => {
          lock.entered = true;
          const previous = await ownedRecord(this.path(id), this.owner, this.sessions.get(id));
          if (!previous || previous.owner !== this.owner) return;
          if (previous.name === name) {
            this.sessions.set(id, previous);
            this.invalidated = true;
            await this.records.remember(recordName(id), previous);
            return;
          }
          await this.save({ ...previous, name, updatedAt: Math.max(now, previous.updatedAt + 1) });
        });
      } catch (error) {
        if (!lock.entered) {
          const local = this.sessions.get(id);
          if (local?.owner === this.owner && local.name !== name) {
            this.sessions.set(id, { ...local, name, updatedAt: Math.max(now, local.updatedAt + 1) });
            this.invalidated = true;
          }
        }
        throw error;
      }
    });
  };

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
    const build = (previous: SessionRecord | undefined): SessionRecord => {
      const record: SessionRecord = {
        ...metadata,
        id,
        name,
        pid: process.pid,
        owner: this.owner,
        identity: processIdentity(),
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
      return record;
    };
    return this.queue(async () => {
      await this.records.start();
      if (directory) this.directories.add(directory);
      if (this.current && this.current !== id) await this.release(this.current, this.owner, this.sessions, this.records);
      const lock = { entered: false };
      try {
        await withFileLock(this.lockPath(id), async () => {
          lock.entered = true;
          const previous = await ownedRecord(this.path(id), this.owner, this.sessions.get(id));
          if (previous && previous.owner !== this.owner && this.sessions.has(id)) return;
          if (entering && this.current === id && previous?.owner === this.owner
            && previous.cwd === metadata.cwd && previous.file === metadata.file && previous.name === name) {
            this.sessions.set(id, previous);
            await this.records.remember(recordName(id), previous);
            return;
          }
          const record = build(previous);
          this.current = id;
          await this.save(record);
        });
      } catch (error) {
        if (!lock.entered) {
          const local = this.sessions.get(id);
          if (!(local && local.owner !== this.owner && this.sessions.has(id))) {
            this.current = id;
            this.sessions.set(id, build(local));
            this.invalidated = true;
          }
        }
        throw error;
      }
    });
  }

  read(): Promise<SidebarProject[]> {
    return this.queue(async () => {
      await Promise.all([this.records.start(), this.acks.start()]);
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        await this.bootstrapHistory();
      }
      const now = Date.now();
      if (await this.prune(now)) this.invalidated = true;
      if (await this.readRecords()) this.invalidated = true;
      const cache = this.cached;
      if (cache && !this.invalidated && now < cache.nextExpiry
        && !cache.running.some((running) => !processAlive(running.pid, running.identity, running.updatedAt, now))) {
        if (!await this.ackStateChanged(cache.ackChecks)) return cloneRows(cache.rows);
        this.invalidated = true;
      }
      const rows = await this.buildSnapshot(now);
      this.invalidated = false;
      return cloneRows(rows);
    });
  }

  private async readRecords(): Promise<boolean> {
    const all = await this.records.all();
    let changed = all.size !== this.observedRecords.size;
    if (!changed) {
      for (const [name, entry] of all) {
        if (this.observedRecords.get(name) !== entry.value) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return false;
    const observed = new Map<string, unknown>();
    const records = new Map<string, SessionRecord>();
    for (const [name, { value }] of all) {
      observed.set(name, value);
      if (typeof value !== "object" || value === null) continue;
      const cached = this.validatedRecords.get(value);
      if (cached !== undefined) {
        if (cached) records.set(cached.id, cached);
        continue;
      }
      const valid = isSessionRecord(value) && name === recordName(value.id) ? value : null;
      this.validatedRecords.set(value, valid);
      if (valid) records.set(valid.id, valid);
    }
    this.observedRecords = observed;
    this.currentRecords = records;
    return true;
  }

  private async ackStateChanged(checks: readonly AckCheck[]): Promise<boolean> {
    if (!checks.length) return false;
    const viewed = await mapLimited(checks, 16, (check) => this.isViewed(check.id, check.completion));
    return viewed.some((value, index) => value !== checks[index]!.viewed);
  }

  private async buildSnapshot(now: number): Promise<SidebarProject[]> {
    const records = new Map(this.currentRecords);
    for (const [id, local] of this.sessions) {
      const stored = records.get(id);
      if (!stored || (stored.owner === this.owner && local.updatedAt >= stored.updatedAt)) records.set(id, local);
    }
    const projects = new Map<string, SidebarProject>();
    const add = (metadata: ProjectMetadata, id = projectKey(metadata.cwd)): SidebarProject => {
      const previous = projects.get(id);
      if (!previous) projects.set(id, { ...metadata, sessions: [] });
      else if (metadata.updatedAt >= previous.updatedAt) Object.assign(previous, metadata, { file: metadata.file ?? previous.file });
      return projects.get(id)!;
    };
    for (const [id, metadata] of this.projects) add(metadata, id);
    const processed = await mapLimited([...records.values()], 16, async (record) => {
      const local = this.sessions.get(record.id) === record;
      let current: SessionRecord | undefined = await this.normalizeFutureRecord(record, now, local);
      if (local && current !== record) this.sessions.set(current.id, current);
      if (current.running && !processAlive(current.pid, current.identity, current.updatedAt, now)) {
        current = await this.recover(current, now);
      }
      if (!current.running && now - clampTimestamp(current.updatedAt, now) > STALE_RECORD_MS && !this.sessions.has(current.id)) {
        current = await this.expireStale(current, now);
      }
      if (!current) return undefined;
      if (!current.running && current.result && now - clampTimestamp(current.result.updatedAt, now) < RESULT_TTL) {
        const viewed = await this.isViewed(current.id, current.result.completion);
        return { current, result: current.result, viewed };
      }
      return { current, result: undefined, viewed: false };
    });
    const ackChecks: AckCheck[] = [];
    const running: RunningCheck[] = [];
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const item of processed) {
      if (!item) continue;
      const { current, result, viewed } = item;
      const target = current.child === undefined
        ? add({ cwd: current.cwd, file: current.file, updatedAt: current.updatedAt })
        : current.running || (result && !viewed)
          ? projects.get(projectKey(current.cwd)) ?? add({ cwd: current.cwd, updatedAt: 0 })
          : undefined;
      if (current.running) {
        target?.sessions.push(sidebarSession(current, "running", current.updatedAt));
        running.push({ pid: current.pid, identity: current.identity, updatedAt: current.updatedAt });
      } else if (result) {
        nextExpiry = Math.min(nextExpiry, result.updatedAt + RESULT_TTL, now + RESULT_TTL);
        ackChecks.push({ id: current.id, completion: result.completion, viewed });
        if (!viewed && target) target.sessions.push(sidebarSession(current, result.state, result.updatedAt, result.completion));
      }
      if (!current.running && !this.sessions.has(current.id)) {
        nextExpiry = Math.min(nextExpiry, current.updatedAt + STALE_RECORD_MS, now + STALE_RECORD_MS);
      }
    }
    const ordered = [...projects.entries()]
      .sort(([leftId, left], [rightId, right]) =>
        sortTimestamp(right.updatedAt, now) - sortTimestamp(left.updatedAt, now) || leftId.localeCompare(rightId))
      .map(([, project]) => project);
    for (const item of ordered) {
      item.sessions.sort((left, right) =>
        sortTimestamp(right.updatedAt, now) - sortTimestamp(left.updatedAt, now) || left.id.localeCompare(right.id));
    }
    const rows = ordered.filter((item, index) => index < 6 || item.sessions.length > 0);
    const key = JSON.stringify(rows);
    if (key !== this.lastSnapshotKey) {
      this.lastSnapshotKey = key;
      this.snapshotRevision++;
    }
    this.cached = { rows, nextExpiry, ackChecks, running };
    return rows;
  }

  viewed(value: SidebarSession): Promise<void> {
    const { id, completion, state } = value;
    if (state === "running" || !completion) return Promise.resolve();
    return this.queue(async () => {
      const marker = ackName(id, completion);
      const path = join(this.root, "acks", marker);
      await withFileLock(`${path}.lock`, async () => {
        const latest = await readJsonFile(path, isAcknowledge).catch(() => undefined);
        const ack = { ...latest, id, completion };
        await writeJsonFile(path, ack);
        await this.acks.remember(marker, ack);
      });
      this.invalidated = true;
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const { records, owner, sessions } = this;
    records.close();
    this.acks.close();
    this.closing = this.queue(async () => {
      const ids = new Set<string>();
      if (this.current) ids.add(this.current);
      for (const [id, record] of sessions) if (record.owner === owner && record.running) ids.add(id);
      for (const id of ids) await this.release(id, owner, sessions, records);
    });
    return this.closing;
  }

  private readonly path = (id: string): string => join(this.root, "sessions", recordName(id));
  private readonly lockPath = (id: string): string => `${this.path(id)}.lock`;

  private async save(value: SessionRecord, records = this.records, sessions = this.sessions): Promise<void> {
    sessions.set(value.id, value);
    this.invalidated = true;
    await writeJsonFile(this.path(value.id), value);
    await records.remember(recordName(value.id), value);
  }

  private async release(id: string, owner: string, sessions: Map<string, SessionRecord>, records: JsonDirectory): Promise<void> {
    const local = sessions.get(id);
    if (local?.owner === owner && !local.running) return;
    await withFileLock(this.lockPath(id), async () => {
      const record = await ownedRecord(this.path(id), owner, sessions.get(id));
      if (record?.owner === owner && record.running) await this.save({ ...record, running: undefined }, records, sessions);
    });
  }

  private async isViewed(id: string, completion: string): Promise<boolean> {
    const value = await this.acks.get(ackName(id, completion));
    return isRecord(value) && value.id === id && value.completion === completion;
  }

  private async prune(now: number): Promise<boolean> {
    if (now - this.lastPruned < PRUNE_INTERVAL_MS) return false;
    this.lastPruned = now;
    const directory = join(this.root, "acks");
    const files = (await entries(directory))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => ({ file: join(directory, entry.name), name: entry.name }));
    let removed = false;
    await mapLimited(files, 16, async ({ file, name }) => {
      const initial = await stat(file).catch(() => undefined);
      if (!initial || now - initial.mtimeMs <= STALE_RECORD_MS) return;
      await withFileLock(`${file}.lock`, async () => {
        const latest = await stat(file).catch(() => undefined);
        if (!latest || now - latest.mtimeMs <= STALE_RECORD_MS) return;
        await rm(file, { force: true }).catch(() => {});
        this.acks.forget(name);
        removed = true;
      }).catch(() => {});
    });
    return removed;
  }

  private async normalizeFutureRecord(record: SessionRecord, now: number, tolerateSkew: boolean): Promise<SessionRecord> {
    const futureAt = (value: number): boolean => tolerateSkew ? isFuture(value, now) : value > now;
    const future = (candidate: SessionRecord): boolean =>
      futureAt(candidate.updatedAt) || (candidate.result !== undefined && futureAt(candidate.result.updatedAt));
    if (!future(record)) return record;
    const normalize = (candidate: SessionRecord): SessionRecord => ({
      ...candidate,
      updatedAt: futureAt(candidate.updatedAt) ? now : candidate.updatedAt,
      ...(candidate.result && futureAt(candidate.result.updatedAt)
        ? { result: { ...candidate.result, updatedAt: now } }
        : {}),
    });
    try {
      return await withFileLock(this.lockPath(record.id), async () => {
        const latest = await readJsonFile(this.path(record.id), isSessionRecord).catch(() => undefined) ?? record;
        if (!future(latest)) {
          await this.records.remember(recordName(latest.id), latest);
          return latest;
        }
        const normalized = normalize(latest);
        await writeJsonFile(this.path(normalized.id), normalized);
        await this.records.remember(recordName(normalized.id), normalized);
        return normalized;
      });
    } catch {
      return normalize(record);
    }
  }

  private async recover(record: SessionRecord, now: number): Promise<SessionRecord> {
    if (!record.running || processAlive(record.pid, record.identity, record.updatedAt, now)) return record;
    const fail = (latest: SessionRecord, running: string, detectedAt: number): SessionRecord => ({
      ...latest,
      running: undefined,
      updatedAt: detectedAt,
      result: { state: "failed", completion: `failed:${running}`, updatedAt: detectedAt },
    });
    try {
      return await withFileLock(this.lockPath(record.id), async () => {
        // recheck under the shared lock: it may have persisted a completion before exiting.
        const latest = await readJsonFile(this.path(record.id), isSessionRecord).catch(() => record) ?? record;
        if (!latest.running || processAlive(latest.pid, latest.identity, latest.updatedAt, now)) {
          await this.records.remember(recordName(latest.id), latest);
          return latest;
        }
        const failed = fail(latest, latest.running, now);
        await writeJsonFile(this.path(failed.id), failed).catch(() => {});
        await this.records.remember(recordName(failed.id), failed);
        return failed;
      });
    } catch {
      const failed = fail(record, record.running, now);
      await this.records.remember(recordName(failed.id), failed);
      return failed;
    }
  }

  private async expireStale(record: SessionRecord, now: number): Promise<SessionRecord | undefined> {
    const stale = (candidate: SessionRecord): boolean =>
      !candidate.running && now - clampTimestamp(candidate.updatedAt, now) > STALE_RECORD_MS && !this.sessions.has(candidate.id);
    if (!stale(record)) return record;
    try {
      return await withFileLock(this.lockPath(record.id), async () => {
        const latest = await readJsonFile(this.path(record.id), isSessionRecord).catch(() => undefined) ?? record;
        if (!stale(latest)) {
          if (latest !== record) await this.records.remember(recordName(latest.id), latest);
          return latest;
        }
        await rm(this.path(record.id), { force: true }).catch(() => {});
        this.records.forget(recordName(record.id));
        return undefined;
      });
    } catch {
      return record;
    }
  }

  private async bootstrapHistory(): Promise<void> {
    const now = Date.now();
    const metadata = await mapLimited((await entries(join(this.root, "projects"))).filter((entry) => entry.isFile() && entry.name.endsWith(".json")), 16, (entry) =>
      readCachedJsonFile(join(this.root, "projects", entry.name), isProjectMetadata));
    for (const value of metadata) {
      if (!value) continue;
      if (value.updatedAt > now) {
        const normalized = { ...value, updatedAt: now };
        await this.saveMetadata(normalized).catch(() => {});
        this.projects.set(projectKey(normalized.cwd), normalized);
        this.invalidated = true;
      } else this.rememberMetadata(value);
    }
    this.trimMetadata();
    const directories = new Map((await entries(this.historyRoot)).filter((entry) => entry.isDirectory()).map((entry) =>
      [projectKey(join(this.historyRoot, entry.name)), join(this.historyRoot, entry.name)] as const));
    for (const directory of this.directories) directories.set(projectKey(directory), directory);
    const discovered = [...directories].filter(([id]) => id !== this.childrenRoot && !id.startsWith(`${this.childrenRoot}/`));
    const discoveredHistory = await mapLimited(discovered, 8, async ([, directory]) => historical(directory));
    for (const value of discoveredHistory) {
      if (value && this.rememberMetadata(value)) await this.saveMetadata(value).catch(() => {});
    }
  }

  private async saveMetadata(metadata: ProjectMetadata): Promise<void> {
    const path = join(this.root, "projects", `${hash(projectKey(metadata.cwd))}.json`);
    await withFileLock(`${path}.lock`, async () => {
      const existing = await readJsonFile(path, isProjectMetadata).catch(() => undefined);
      const existingUpdated = existing && existing.updatedAt <= Date.now() ? existing.updatedAt : -Infinity;
      if (existing && existingUpdated >= metadata.updatedAt) {
        this.rememberMetadata(existing);
        return;
      }
      const merged = { ...metadata, ...(existing?.file && !metadata.file ? { file: existing.file } : {}) };
      await writeJsonFile(path, merged);
      this.rememberMetadata(merged);
    });
  }

  private rememberMetadata(metadata: ProjectMetadata): boolean {
    const id = projectKey(metadata.cwd);
    const previous = this.projects.get(id);
    if (previous && previous.updatedAt >= metadata.updatedAt) return false;
    this.projects.set(id, { cwd: metadata.cwd, file: metadata.file, updatedAt: metadata.updatedAt });
    this.invalidated = true;
    if (this.projects.size > MAX_PROJECT_METADATA * 2) this.trimMetadata();
    return true;
  }

  private trimMetadata(): void {
    if (this.projects.size <= MAX_PROJECT_METADATA) return;
    const now = Date.now();
    const ordered = [...this.projects.entries()]
      .sort(([leftId, left], [rightId, right]) => sortTimestamp(right.updatedAt, now) - sortTimestamp(left.updatedAt, now) || leftId.localeCompare(rightId));
    for (const [removed] of ordered.slice(MAX_PROJECT_METADATA)) this.projects.delete(removed);
  }

  private readonly queue = <T>(action: () => Promise<T>): Promise<T> =>
    withPathMutationQueue(join(this.root, "sessions"), action); // the host queue survives extension reloads; no old context is retained by queued work.
}
