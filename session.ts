import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { Persona } from "./agents/personas.ts";
import { isRecord } from "./util.ts";

export type UsageValues = {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  reasoning?: unknown;
  totalTokens?: unknown;
  cost?: unknown;
};

export type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  cost: number;
  messages: number;
};

export type UsageCount = Pick<UsageTotals, "total" | "cost" | "messages">;
export type UsageRecord = { usage: UsageValues; model: string; turn: boolean };

export const USER_ROLE = "user";
export const ASSISTANT_ROLE = "assistant";
export const TOOL_RESULT_ROLE = "toolResult";

const finiteAmount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const amount = (value: unknown): number => finiteAmount(value) ?? 0;
const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

export const emptyCount = (): UsageCount => ({ total: 0, cost: 0, messages: 0 });

export const emptyTotals = (): UsageTotals => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0,
});

const USAGE_COUNT_KEYS = ["total", "cost", "messages"] as const;
const USAGE_TOTAL_KEYS = Object.keys(emptyTotals());

const hasNumbers = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  for (const key of keys) {
    if (typeof value[key] !== "number") return false;
  }
  return true;
};

export function addCount(target: UsageCount, source: UsageCount): void {
  target.total += source.total;
  target.cost += source.cost;
  target.messages += source.messages;
}

export const addTotals = (target: UsageTotals, source: UsageTotals): void => {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.reasoning += source.reasoning;
  addCount(target, source);
};

export const isUsageCount = (value: unknown): value is UsageCount =>
  isRecord(value) && hasNumbers(value, USAGE_COUNT_KEYS);

export const isUsageTotals = (value: unknown): value is UsageTotals =>
  isRecord(value) && hasNumbers(value, USAGE_TOTAL_KEYS);

export const usageTotal = (usage: UsageValues): number =>
  finiteAmount(usage.totalTokens) ?? amount(usage.input) + amount(usage.output) + amount(usage.cacheRead) + amount(usage.cacheWrite);

export const usageCost = (usage: UsageValues): number => amount(isRecord(usage.cost) ? usage.cost.total : undefined);

export function addUsage(target: UsageTotals, usage: UsageValues, turn: boolean): void {
  target.input += amount(usage.input);
  target.output += amount(usage.output);
  target.cacheRead += amount(usage.cacheRead);
  target.cacheWrite += amount(usage.cacheWrite);
  target.reasoning += amount(usage.reasoning);
  target.total += usageTotal(usage);
  target.cost += usageCost(usage);
  if (turn) target.messages++;
}

export type EntryKind = "session" | "message" | "usage" | "compaction" | "branch_summary" | "custom" | "other";

const ENTRY_KINDS: ReadonlySet<unknown> = new Set(["session", "message", "usage", "compaction", "branch_summary", "custom"]);

export function entryKind(entry: unknown): EntryKind {
  if (!isRecord(entry)) return "other";
  return ENTRY_KINDS.has(entry.type) ? entry.type as EntryKind : "other";
}

export const isSummaryEntry = (entry: unknown): boolean => {
  const kind = entryKind(entry);
  return kind === "compaction" || kind === "branch_summary";
};

/** Conversation message entry; narrows typed SDK session entries without changing runtime rules. */
export function isMessageEntry(entry: unknown): entry is SessionMessageEntry {
  return isRecord(entry) && entry.type === "message" && isRecord(entry.message);
}

export function messageOf(entry: unknown, role?: string): Record<string, unknown> | undefined {
  if (!isMessageEntry(entry)) return undefined;
  const message = entry.message as unknown as Record<string, unknown>;
  if (role !== undefined && message.role !== role) return undefined;
  return message;
}

export function compactionOf(entry: unknown): { summary: string; tokensBefore: number } | undefined {
  if (!isRecord(entry) || entry.type !== "compaction") return undefined;
  return {
    summary: typeof entry.summary === "string" ? entry.summary : "",
    tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
  };
}

export function customEntryOf(entry: unknown, customType?: string): { customType: string; data: unknown } | undefined {
  if (!isRecord(entry) || entry.type !== "custom" || typeof entry.customType !== "string") return undefined;
  if (customType !== undefined && entry.customType !== customType) return undefined;
  return { customType: entry.customType, data: entry.data };
}

export function lastCustomEntryData(entries: Iterable<unknown>, customType: string): unknown {
  let data: unknown;
  for (const entry of entries) {
    const custom = customEntryOf(entry, customType);
    if (custom) data = custom.data;
  }
  return data;
}

export type SessionHeader = {
  type: "session";
  id?: string;
  version?: number;
  cwd?: string;
  timestamp?: string;
  parentSession?: string;
};

export const timestampValue = (value: unknown): number => typeof value === "string" ? Date.parse(value) : Number.NaN;

export const entryTimestamp = (entry: unknown): number => isRecord(entry) ? timestampValue(entry.timestamp) : Number.NaN;

export function sessionHeader(value: unknown): SessionHeader | undefined {
  if (!isRecord(value) || value.type !== "session") return undefined;
  return {
    type: "session",
    id: typeof value.id === "string" ? value.id : undefined,
    version: typeof value.version === "number" ? value.version : undefined,
    cwd: typeof value.cwd === "string" ? value.cwd : undefined,
    timestamp: typeof value.timestamp === "string" ? value.timestamp : undefined,
    parentSession: typeof value.parentSession === "string" ? value.parentSession : undefined,
  };
}

export function firstSessionHeader(entries: Iterable<unknown>): SessionHeader | undefined {
  for (const entry of entries) {
    const header = sessionHeader(entry);
    if (header) return header;
  }
  return undefined;
}

/** A forked session copies its parent's history; entries before the parent link timestamp belong to the parent. */
export function sessionForkTime(header: SessionHeader | undefined): number | undefined {
  if (!header?.parentSession) return undefined;
  const time = timestampValue(header.timestamp);
  return Number.isFinite(time) ? time : undefined;
}

export function sessionBufferHeader(buf: Buffer): { header?: SessionHeader; entriesStart: number; forkedAt?: number } {
  let start = 0;
  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start);
    const end = newline < 0 ? buf.length : newline;
    const line = buf.subarray(start, end).toString("utf8").replace(/^\uFEFF/, "").trim();
    start = end + 1;
    if (!line) continue;
    try {
      const value: unknown = JSON.parse(line);
      const header = sessionHeader(value);
      if (!header) break;
      const forkedAt = sessionForkTime(header);
      return { header, entriesStart: Math.min(start, buf.length), ...(forkedAt === undefined ? {} : { forkedAt }) };
    } catch {
      break;
    }
  }
  return { entriesStart: 0 };
}

/** Legacy parents duplicated subagent usage as `usage` entries; child session files own it now. */
const USAGE_KINDS: ReadonlySet<EntryKind> = new Set(["message", "usage", "compaction", "branch_summary"]);

export function entryUsage(entry: unknown): UsageRecord | undefined {
  if (!isRecord(entry)) return;
  const kind = entryKind(entry);
  if (!USAGE_KINDS.has(kind)) return;
  if (kind === "usage" && typeof entry.kind === "string" && entry.kind.startsWith("subagent")) return;
  let source: Record<string, unknown> | undefined;
  let turn = false;
  if (kind === "message") {
    const message = messageOf(entry);
    if (message && (message.role === ASSISTANT_ROLE || message.role === TOOL_RESULT_ROLE)) {
      source = message;
      turn = message.role === ASSISTANT_ROLE;
    }
  } else {
    source = entry;
  }
  if (!source) return;
  const usage = source.usage;
  if (!isRecord(usage)) return;
  const model = typeof source.model === "string" ? source.model : "";
  const provider = typeof source.provider === "string" ? source.provider : "";
  return { usage, model: model ? (provider ? `${provider}/${model}` : model) : "unknown", turn };
}

export function transcriptTotals(entries: Iterable<unknown>): UsageTotals {
  const totals = emptyTotals();
  for (const entry of entries) {
    const found = entryUsage(entry);
    if (found) addUsage(totals, found.usage, found.turn);
  }
  return totals;
}

export const METRICS_ENTRY = "piutify.session-metrics";
export const PERSONA_STATE = "golden-ratio:persona";
export const CHILD_STATE = "golden-ratio:subagent";
export const WAKE = "golden-ratio:wake";
export const AUTO_RESUME = "golden-ratio:auto-resume";

export type SessionMetrics = { elapsed: number; turns: number };

export function isSessionMetrics(value: unknown): value is SessionMetrics {
  return isRecord(value)
    && typeof value.elapsed === "number" && Number.isFinite(value.elapsed) && value.elapsed >= 0
    && typeof value.turns === "number" && Number.isSafeInteger(value.turns) && value.turns >= 0;
}

export function sessionMetrics(entries: readonly unknown[]): SessionMetrics {
  let elapsed = 0;
  let turns = 0;
  let start = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const data = customEntryOf(entries[index], METRICS_ENTRY)?.data;
    if (!isSessionMetrics(data)) continue;
    elapsed = data.elapsed;
    turns = data.turns;
    start = index + 1;
    break;
  }

  const tools = new Map<string, { end: number }>();
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    const message = messageOf(entry);
    if (!message) continue;
    if (message.role === ASSISTANT_ROLE) {
      turns++;
      const messageTime = message.timestamp;
      if (typeof messageTime !== "number" || !Number.isFinite(messageTime)) continue;
      const entryTime = entryTimestamp(entry);
      const window = { end: Number.isFinite(entryTime) ? Math.max(messageTime, entryTime) : messageTime };
      elapsed += window.end - messageTime;
      const parts = message.content;
      if (isArray(parts)) {
        for (const part of parts) {
          if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") tools.set(part.id, window);
        }
      }
    } else if (message.role === TOOL_RESULT_ROLE) {
      const toolCallId = message.toolCallId;
      if (typeof toolCallId !== "string") continue;
      const window = tools.get(toolCallId);
      if (!window) continue;
      const timestamp = entryTimestamp(entry);
      if (Number.isFinite(timestamp) && timestamp > window.end) {
        elapsed += timestamp - window.end;
        window.end = timestamp;
      }
    }
  }
  return { elapsed, turns };
}

export interface PersonaState { name?: string; previousTools?: string[]; }

export function isPersonaState(value: unknown): value is PersonaState {
  return isRecord(value)
    && (value.name === undefined || typeof value.name === "string")
    && (value.previousTools === undefined
      || (isArray(value.previousTools) && value.previousTools.every((tool) => typeof tool === "string")));
}

export type ChildStatus = "idle" | "running" | "done" | "paused" | "interrupted" | "error";

export interface ChildState {
  id: string;
  parentId: string;
  persona: Persona;
  sessionFile: string;
  status: ChildStatus;
  error?: string;
  elapsedMs?: number;
  startedAt?: number;
  finishedAt?: number;
  lastToolAt?: number;
}

export type ChildIndex = Pick<ChildState, "id" | "parentId" | "persona" | "sessionFile">;
const CHILD_STATUSES: ReadonlySet<unknown> = new Set<ChildStatus>(["idle", "running", "done", "paused", "interrupted", "error"]);

interface ChildRecord extends Record<string, unknown> {
  id: string;
  parentId: string;
  sessionFile: string;
  persona: Record<string, unknown> & { name: string };
}

function isChildRecord(value: unknown): value is ChildRecord {
  return isRecord(value)
    && typeof value.id === "string" && typeof value.parentId === "string" && typeof value.sessionFile === "string"
    && isRecord(value.persona) && typeof value.persona.name === "string";
}

export function isChildState(value: unknown): value is ChildState {
  return isChildRecord(value) && CHILD_STATUSES.has(value.status);
}

export function childIndexOf(value: unknown): ChildIndex | undefined {
  if (!isChildRecord(value)) return undefined;
  return { id: value.id, parentId: value.parentId, persona: value.persona as unknown as Persona, sessionFile: value.sessionFile };
}
