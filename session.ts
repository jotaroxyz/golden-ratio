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

const COUNT_KEYS = ["total", "cost", "messages"] as const;
const USAGE_KEYS = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
const TOTAL_KEYS = [...USAGE_KEYS, ...COUNT_KEYS];

const finiteAmount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const amount = (value: unknown): number => finiteAmount(value) ?? 0;
const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

export const emptyCount = (): UsageCount => ({ total: 0, cost: 0, messages: 0 });
export const emptyTotals = (): UsageTotals => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0,
});

export function addCount(target: UsageCount, source: UsageCount): void {
  for (const key of COUNT_KEYS) target[key] += source[key];
}

export const addTotals = (target: UsageTotals, source: UsageTotals): void => {
  for (const key of USAGE_KEYS) target[key] += source[key];
  addCount(target, source);
};

export const isUsageCount = (value: unknown): value is UsageCount =>
  isRecord(value) && COUNT_KEYS.every((key) => typeof value[key] === "number");
export const isUsageTotals = (value: unknown): value is UsageTotals =>
  isRecord(value) && TOTAL_KEYS.every((key) => typeof value[key] === "number");
export const usageTotal = (usage: UsageValues): number =>
  finiteAmount(usage.totalTokens) ?? amount(usage.input) + amount(usage.output) + amount(usage.cacheRead) + amount(usage.cacheWrite);
export const usageCost = (usage: UsageValues): number => amount(isRecord(usage.cost) ? usage.cost.total : undefined);

export function addUsage(target: UsageTotals, usage: UsageValues, turn: boolean): void {
  for (const key of USAGE_KEYS) target[key] += amount(usage[key]);
  target.total += usageTotal(usage);
  target.cost += usageCost(usage);
  if (turn) target.messages++;
}

export type EntryKind = "session" | "message" | "usage" | "compaction" | "branch_summary" | "custom" | "other";
const ENTRY_KINDS: ReadonlySet<unknown> = new Set(["session", "message", "usage", "compaction", "branch_summary", "custom"]);
const SUMMARY_KINDS: ReadonlySet<EntryKind> = new Set(["compaction", "branch_summary"]);
const USAGE_KINDS: ReadonlySet<EntryKind> = new Set(["message", "usage", "compaction", "branch_summary"]);

export const entryKind = (entry: unknown): EntryKind => isRecord(entry) && ENTRY_KINDS.has(entry.type) ? entry.type as EntryKind : "other";
export const isSummaryEntry = (entry: unknown): boolean => SUMMARY_KINDS.has(entryKind(entry));
export const isMessageEntry = (entry: unknown): entry is SessionMessageEntry =>
  isRecord(entry) && entry.type === "message" && isRecord(entry.message);

export const messageOf = (entry: unknown, role?: string): Record<string, unknown> | undefined =>
  isMessageEntry(entry) && (role === undefined || (entry.message as unknown as Record<string, unknown>).role === role)
    ? entry.message as unknown as Record<string, unknown>
    : undefined;

export const compactionOf = (entry: unknown): { summary: string; tokensBefore: number } | undefined =>
  isRecord(entry) && entry.type === "compaction"
    ? { summary: typeof entry.summary === "string" ? entry.summary : "", tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0 }
    : undefined;

export const customEntryOf = (entry: unknown, customType?: string): { customType: string; data: unknown } | undefined =>
  isRecord(entry) && entry.type === "custom" && typeof entry.customType === "string" && (customType === undefined || entry.customType === customType)
    ? { customType: entry.customType, data: entry.data }
    : undefined;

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
export const sessionForkTime = (header: SessionHeader | undefined): number | undefined => {
  const time = header?.parentSession ? timestampValue(header.timestamp) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
};

export function sessionBufferHeader(buf: Buffer): { header?: SessionHeader; entriesStart: number; forkedAt?: number } {
  let start = 0;
  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start);
    const line = buf.subarray(start, newline < 0 ? buf.length : newline).toString("utf8").replace(/^\uFEFF/, "").trim();
    start = (newline < 0 ? buf.length : newline) + 1;
    if (!line) continue;
    try {
      const header = sessionHeader(JSON.parse(line) as unknown);
      if (!header) break;
      const forkedAt = sessionForkTime(header);
      return { header, entriesStart: Math.min(start, buf.length), ...(forkedAt === undefined ? {} : { forkedAt }) };
    } catch {
      break;
    }
  }
  return { entriesStart: 0 };
}

export function entryUsage(entry: unknown): UsageRecord | undefined {
  if (!isRecord(entry)) return undefined;
  const kind = entryKind(entry);
  if (!USAGE_KINDS.has(kind) || (kind === "usage" && typeof entry.kind === "string" && entry.kind.startsWith("subagent"))) return undefined;
  const message = kind === "message" ? messageOf(entry) : undefined;
  const source = kind === "message"
    ? (message && (message.role === ASSISTANT_ROLE || message.role === TOOL_RESULT_ROLE) ? message : undefined)
    : entry;
  if (!source || !isRecord(source.usage)) return undefined;
  const model = typeof source.model === "string" && source.model
    ? (typeof source.provider === "string" && source.provider ? `${source.provider}/${source.model}` : source.model)
    : "unknown";
  return {
    usage: source.usage,
    model,
    turn: message?.role === ASSISTANT_ROLE,
  };
}

type TotalsCache = { length: number; last: unknown; totals: UsageTotals };
const totalsCache = new WeakMap<object, TotalsCache>();

export function transcriptTotals(entries: Iterable<unknown>): UsageTotals {
  if (!isArray(entries)) {
    const totals = emptyTotals();
    for (const entry of entries) {
      const found = entryUsage(entry);
      if (found) addUsage(totals, found.usage, found.turn);
    }
    return totals;
  }
  const first = entries[0];
  const last = entries[entries.length - 1];
  const cached = typeof first === "object" && first !== null ? totalsCache.get(first) : undefined;
  const totals = emptyTotals();
  let start = 0;
  if (cached && cached.length <= entries.length && cached.last === entries[cached.length - 1]) {
    Object.assign(totals, cached.totals);
    start = cached.length;
  }
  for (let index = start; index < entries.length; index++) {
    const found = entryUsage(entries[index]);
    if (found) addUsage(totals, found.usage, found.turn);
  }
  if (typeof first === "object" && first !== null && entries.length > 0 && typeof last === "object" && last !== null) {
    totalsCache.set(first, { length: entries.length, last, totals: { ...totals } });
  }
  return totals;
}

export const METRICS_ENTRY = "piutify.session-metrics";
export const PERSONA_STATE = "golden-ratio:persona";
export const CHILD_STATE = "golden-ratio:subagent";
export const WAKE = "golden-ratio:wake";
export const AUTO_RESUME = "golden-ratio:auto-resume";

export type SessionMetrics = { elapsed: number; turns: number };

export const isSessionMetrics = (value: unknown): value is SessionMetrics =>
  isRecord(value)
  && finiteAmount(value.elapsed) !== undefined
  && Number.isSafeInteger(value.turns)
  && (value.turns as number) >= 0;

type SessionMetricsCache = {
  length: number;
  last: unknown;
  elapsed: number;
  turns: number;
  tools: Map<string, { end: number }>;
};
const sessionMetricsCache = new WeakMap<object, SessionMetricsCache>();

const metricsDataOf = (entry: unknown): SessionMetrics | undefined => {
  if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== METRICS_ENTRY) return undefined;
  const data = entry.data;
  return isSessionMetrics(data) ? data : undefined;
};

export function sessionMetrics(entries: readonly unknown[]): SessionMetrics {
  const first = entries[0];
  const last = entries[entries.length - 1];
  const cached = typeof first === "object" && first !== null ? sessionMetricsCache.get(first) : undefined;
  let elapsed = 0;
  let turns = 0;
  const tools = new Map<string, { end: number }>();
  let start: number;
  if (cached && cached.length <= entries.length && cached.last === entries[cached.length - 1]) {
    elapsed = cached.elapsed;
    turns = cached.turns;
    for (const [id, window] of cached.tools) tools.set(id, { end: window.end });
    start = cached.length;
  } else {
    let checkpoint = -1;
    for (let index = entries.length - 1; index >= 0; index--) {
      const data = metricsDataOf(entries[index]);
      if (data) {
        elapsed = data.elapsed;
        turns = data.turns;
        checkpoint = index;
        break;
      }
    }
    start = checkpoint + 1;
  }
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index];
    const data = metricsDataOf(entry);
    if (data) {
      elapsed = data.elapsed;
      turns = data.turns;
      tools.clear();
    }
    const message = messageOf(entry);
    if (!message) continue;
    if (message.role === ASSISTANT_ROLE) {
      turns++;
      if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) continue;
      const timestamp = entryTimestamp(entry);
      const end = Number.isFinite(timestamp) ? Math.max(message.timestamp, timestamp) : message.timestamp;
      const window = { end };
      elapsed += end - message.timestamp;
      for (const part of isArray(message.content) ? message.content : []) {
        if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") tools.set(part.id, window);
      }
    } else if (message.role === TOOL_RESULT_ROLE && typeof message.toolCallId === "string") {
      const window = tools.get(message.toolCallId);
      const timestamp = entryTimestamp(entry);
      if (window && Number.isFinite(timestamp) && timestamp > window.end) {
        elapsed += timestamp - window.end;
        window.end = timestamp;
      }
    }
  }
  if (typeof first === "object" && first !== null && entries.length > 0 && typeof last === "object" && last !== null) {
    sessionMetricsCache.set(first, { length: entries.length, last, elapsed, turns, tools });
  }
  return { elapsed, turns };
}

export interface PersonaState { name?: string; previousTools?: string[]; }

export const isPersonaState = (value: unknown): value is PersonaState =>
  isRecord(value)
  && (value.name === undefined || typeof value.name === "string")
  && (value.previousTools === undefined || (isArray(value.previousTools) && value.previousTools.every((tool) => typeof tool === "string")));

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

type ChildRecord = Record<string, unknown>
  & Record<"id" | "parentId" | "sessionFile", string>
  & { persona: { name: string } };

const isChildRecord = (value: unknown): value is ChildRecord =>
  isRecord(value)
  && typeof value.id === "string"
  && typeof value.parentId === "string"
  && typeof value.sessionFile === "string"
  && isRecord(value.persona)
  && typeof value.persona.name === "string";

export const isChildState = (value: unknown): value is ChildState => isChildRecord(value) && CHILD_STATUSES.has(value.status);

export const childIndexOf = (value: unknown): ChildIndex | undefined =>
  isChildRecord(value) ? { id: value.id, parentId: value.parentId, persona: value.persona as unknown as Persona, sessionFile: value.sessionFile } : undefined;
