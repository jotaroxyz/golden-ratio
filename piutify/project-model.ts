import { createHash } from "node:crypto";
import { win32 } from "node:path";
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

export type SidebarState = SidebarSession["state"];
export type ProjectMetadata = Omit<SidebarProject, "sessions">;

export interface SessionRecord extends ProjectMetadata {
  id: string;
  name: string;
  pid: number;
  owner: string;
  running?: string;
  result?: { state: "done" | "failed"; completion: string; updatedAt: number };
}

export const RESULT_TTL = 30_000;
export const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
export const recordName = (id: string): string => `${hash(id)}.json`;
export const ackName = (id: string, completion: string): string => `${hash(`${id}\0${completion}`)}.json`;

export const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const directoryPath = (value: unknown): value is string => text(value) && (value.startsWith("/") || win32.isAbsolute(value));

export function isProjectMetadata(value: unknown): value is ProjectMetadata & Record<string, unknown> {
  return isRecord(value) && directoryPath(value.cwd) && timestamp(value.updatedAt)
    && (value.file === undefined || text(value.file));
}

export function isSessionRecord(value: unknown): value is SessionRecord {
  if (!isRecord(value) || !isProjectMetadata(value) || !text(value.id) || typeof value.name !== "string" || !text(value.owner)
    || typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0 || value.pid > 0x7fffffff
    || !value.id.startsWith(`${value.pid}:`) || value.id.length <= `${value.pid}:`.length
    || (value.running !== undefined && !text(value.running))) return false;
  const result = value.result;
  return result === undefined || (isRecord(result) && (result.state === "done" || result.state === "failed")
    && text(result.completion) && timestamp(result.updatedAt));
}
