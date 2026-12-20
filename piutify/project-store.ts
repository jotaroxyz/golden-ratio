import { randomUUID } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { JsonDirectory, readJsonFile, writeJsonFile } from "../storage.ts";
import { isRecord } from "../util.ts";
import { STALE_RECORD_MS, ackName, isSessionRecord, recordName, type SessionRecord } from "./project-model.ts";

export class ProjectRecordStore {
  readonly owner = randomUUID();
  private readonly records: JsonDirectory;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(private readonly root: string) {
    this.records = new JsonDirectory(join(root, "sessions"));
  }

  start(): Promise<void> {
    return this.records.start();
  }

  all() {
    return this.records.all();
  }

  localEntries(): IterableIterator<[string, SessionRecord]> {
    return this.sessions.entries();
  }

  hasLocal(id: string): boolean {
    return this.sessions.has(id);
  }

  path(id: string): string {
    return join(this.root, "sessions", recordName(id));
  }

  forget(id: string): void {
    this.records.forget(recordName(id));
  }

  remember(id: string, value: SessionRecord): Promise<void> {
    return this.records.remember(recordName(id), value);
  }

  async owned(id: string): Promise<SessionRecord | undefined> {
    const local = this.sessions.get(id);
    let value: SessionRecord | undefined;
    try {
      value = await readJsonFile(this.path(id), isSessionRecord);
    } catch {
      // An unreadable record cannot beat the state this process still holds in memory.
      return local;
    }
    if (!value) return local;
    return local && value.owner === this.owner && local.updatedAt > value.updatedAt ? local : value;
  }

  async save(value: SessionRecord): Promise<void> {
    this.sessions.set(value.id, value);
    await writeJsonFile(this.path(value.id), value);
    await this.records.remember(recordName(value.id), value);
  }

  async stop(id: string): Promise<void> {
    const record = await this.owned(id);
    if (record?.owner === this.owner && record.running) await this.save({ ...record, running: undefined });
  }

  close(): void {
    this.records.close();
  }
}

export class ProjectAckStore {
  private readonly acks: JsonDirectory;
  private readonly acknowledged = new Map<string, number>();

  constructor(private readonly root: string) {
    this.acks = new JsonDirectory(join(root, "acks"));
  }

  start(): Promise<void> {
    return this.acks.start();
  }

  async acknowledge(id: string, completion: string): Promise<void> {
    const marker = ackName(id, completion);
    this.acknowledged.set(marker, Date.now());
    await writeJsonFile(join(this.root, "acks", marker), { id, completion });
    await this.acks.remember(marker, { id, completion });
  }

  async isViewed(id: string, completion: string): Promise<boolean> {
    const marker = ackName(id, completion);
    if (this.acknowledged.has(marker)) return true;
    const value = await this.acks.get(marker);
    return isRecord(value) && value.id === id && value.completion === completion;
  }

  forget(marker: string): void {
    this.acks.forget(marker);
  }

  async prune(now: number): Promise<void> {
    for (const [marker, at] of this.acknowledged) {
      if (now - at > STALE_RECORD_MS) this.acknowledged.delete(marker);
    }
    const directory = join(this.root, "acks");
    const directoryEntries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of directoryEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = join(directory, entry.name);
      const info = await stat(file).catch(() => undefined);
      if (!info || now - info.mtimeMs <= STALE_RECORD_MS) continue;
      await rm(file, { force: true }).catch(() => {});
      this.acks.forget(entry.name);
    }
  }

  close(): void {
    this.acks.close();
  }
}
