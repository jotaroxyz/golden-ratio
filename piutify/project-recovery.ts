import { rm } from "node:fs/promises";
import { isAlive } from "../fs.ts";
import { readJsonFile, writeJsonFile } from "../storage.ts";
import {
  PRUNE_INTERVAL_MS,
  STALE_RECORD_MS,
  isSessionRecord,
  type SessionRecord,
} from "./project-model.ts";
import type { ProjectAckStore, ProjectRecordStore } from "./project-store.ts";

export class ProjectMaintenance {
  private lastPruned = 0;

  constructor(
    private readonly records: ProjectRecordStore,
    private readonly acks: ProjectAckStore,
  ) {}

  async recover(record: SessionRecord): Promise<SessionRecord> {
    if (!record.running || isAlive(record.pid)) return record;
    // recheck after the pid has died: it may have persisted a completion before exiting.
    let latest: SessionRecord;
    try { latest = await readJsonFile(this.records.path(record.id), isSessionRecord) ?? record; }
    catch { latest = record; }
    if (!latest.running || isAlive(latest.pid)) {
      await this.records.remember(latest.id, latest);
      return latest;
    }
    const failed: SessionRecord = {
      ...latest, running: undefined,
      result: { state: "failed", completion: `failed:${latest.running}`, updatedAt: Date.now() },
    };
    await writeJsonFile(this.records.path(failed.id), failed).catch(() => {});
    await this.records.remember(failed.id, failed);
    return failed;
  }

  async expireStale(record: SessionRecord, now: number): Promise<boolean> {
    if (record.running || now - record.updatedAt <= STALE_RECORD_MS || this.records.hasLocal(record.id)) return false;
    await rm(this.records.path(record.id), { force: true }).catch(() => {});
    this.records.forget(record.id);
    return true;
  }

  async prune(now: number): Promise<void> {
    if (now - this.lastPruned < PRUNE_INTERVAL_MS) return;
    this.lastPruned = now;
    await this.acks.prune(now);
  }
}
