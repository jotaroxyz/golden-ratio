import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dataDir, hostSessionsDir, projectKey, subagentSessionsDir } from "../paths.ts";
import { withPathMutationQueue } from "../storage.ts";
import { bootstrapHistory } from "./project-history.ts";
import {
  RESULT_TTL,
  isSessionRecord,
  recordName,
  type ProjectMetadata,
  type SessionRecord,
  type SidebarProject,
  type SidebarSession,
  type SidebarState,
} from "./project-model.ts";
import { ProjectMaintenance } from "./project-recovery.ts";
import { ProjectAckStore, ProjectRecordStore } from "./project-store.ts";

export type { SidebarProject, SidebarSession } from "./project-model.ts";

export const piutifyRoot = (): string => join(dataDir(), "piutify");

export class SidebarProjects {
  private owner = "";
  private records!: ProjectRecordStore;
  private acks!: ProjectAckStore;
  private maintenance!: ProjectMaintenance;
  private readonly projects = new Map<string, ProjectMetadata>();
  private readonly directories = new Set<string>();
  private readonly historyRoot = hostSessionsDir();
  private readonly childrenRoot = projectKey(subagentSessionsDir());
  private current?: string;
  private bootstrapped = false;
  private closed = false;
  private closing?: Promise<void>;

  constructor(private readonly root = piutifyRoot()) {
    this.openStores();
  }

  private openStores(): void {
    this.records = new ProjectRecordStore(this.root);
    this.acks = new ProjectAckStore(this.root);
    this.owner = this.records.owner;
    this.maintenance = new ProjectMaintenance(this.records, this.acks);
  }

  /** Reopen a closed project store for a new session on the same extension runtime. */
  reopen(): void {
    if (!this.closed) return;
    this.closed = false;
    this.closing = undefined;
    this.current = undefined;
    this.openStores();
  }

  enter(ctx: ExtensionContext): Promise<void> {
    return this.change(undefined, ctx, true);
  }

  update(state: SidebarState | undefined, ctx: ExtensionContext): Promise<void> {
    return this.change(state, ctx, false);
  }

  private change(state: SidebarState | undefined, ctx: ExtensionContext, entering: boolean): Promise<void> {
    if (this.closed) return Promise.resolve();
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    const metadata = {
      id: `${process.pid}:${sessionId}`,
      cwd: ctx.cwd,
      name: manager.getSessionName() || sessionId,
      file: manager.getSessionFile(),
      updatedAt: Date.now(),
    };
    const directory = manager.getSessionDir();
    return this.queue(async () => {
      await this.records.start();
      if (directory) this.directories.add(directory);
      if (this.current && this.current !== metadata.id) await this.records.stop(this.current);
      const previous = await this.records.owned(metadata.id);
      if (previous && previous.owner !== this.owner && this.records.hasLocal(metadata.id)) return;
      const record: SessionRecord = {
        ...metadata,
        pid: process.pid,
        owner: this.owner,
        updatedAt: Math.max(metadata.updatedAt, (previous?.updatedAt ?? 0) + 1),
        running: previous?.owner === this.owner ? previous.running : undefined,
        result: previous?.result,
      };
      if (state === "running") record.running ??= randomUUID();
      else if (!entering) {
        record.running = undefined;
        if (state) record.result = { state, completion: randomUUID(), updatedAt: record.updatedAt };
      }
      this.current = record.id;
      await this.records.save(record);
    });
  }

  read(): Promise<SidebarProject[]> {
    return this.queue(async () => {
      await Promise.all([this.records.start(), this.acks.start()]);
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        await bootstrapHistory({
          root: this.root,
          historyRoot: this.historyRoot,
          childrenRoot: this.childrenRoot,
          directories: this.directories,
          remember: (metadata) => this.remember(metadata),
        });
      }
      const records = new Map<string, SessionRecord>();
      for (const [name, { value }] of await this.records.all()) {
        if (isSessionRecord(value) && name === recordName(value.id)) records.set(value.id, value);
      }
      for (const [id, local] of this.records.localEntries()) {
        const stored = records.get(id);
        if (!stored || (stored.owner === this.owner && local.updatedAt >= stored.updatedAt)) records.set(id, local);
      }
      const projects = new Map<string, SidebarProject>();
      const add = (metadata: ProjectMetadata) => {
        const id = projectKey(metadata.cwd);
        const previous = projects.get(id);
        if (!previous) projects.set(id, { ...metadata, sessions: [] });
        else if (metadata.updatedAt >= previous.updatedAt) Object.assign(previous, metadata, { file: metadata.file ?? previous.file });
        return projects.get(id)!;
      };
      for (const metadata of this.projects.values()) add(metadata);
      const now = Date.now();
      await this.maintenance.prune(now);
      for (const record of records.values()) {
        const current = await this.maintenance.recover(record);
        if (await this.maintenance.expireStale(current, now)) continue;
        const target = add({ cwd: current.cwd, file: current.file, updatedAt: current.updatedAt });
        const base = { id: current.id, cwd: current.cwd, name: current.name, file: current.file };
        if (current.running) target.sessions.push({ ...base, state: "running", updatedAt: current.updatedAt });
        else if (current.result && now - current.result.updatedAt < RESULT_TTL
          && !await this.acks.isViewed(current.id, current.result.completion)) {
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
      await this.acks.acknowledge(id, completion);
    });
  }

  close(): Promise<void> {
    this.closed = true;
    const records = this.records;
    const session = this.current;
    records.close();
    this.acks.close();
    return this.closing ??= this.queue(async () => { if (session) await records.stop(session); });
  }

  private queue<T>(action: () => Promise<T>): Promise<T> {
    // the host queue survives extension reloads; no old context is retained by queued work.
    return withPathMutationQueue(join(this.root, "sessions"), action);
  }

  private remember(metadata: ProjectMetadata): boolean {
    const id = projectKey(metadata.cwd);
    const previous = this.projects.get(id);
    if (previous && previous.updatedAt >= metadata.updatedAt) return false;
    this.projects.set(id, metadata);
    return true;
  }
}
