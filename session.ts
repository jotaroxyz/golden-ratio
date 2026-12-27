import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { Persona } from "./agents/personas.ts";
import { isThinkingLevel } from "./agents/model.ts";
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
  isRecord(value) && COUNT_KEYS.every((key) => finiteAmount(value[key]) !== undefined);
export const isUsageTotals = (value: unknown): value is UsageTotals =>
  isRecord(value) && TOTAL_KEYS.every((key) => finiteAmount(value[key]) !== undefined);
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

/** Header timestamp of a forked session, retained for display/legacy metadata; use sessionTranscriptEntries for provenance. */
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

type ForkOrigin = { ids: ReadonlySet<string>; signatures: ReadonlySet<string> };
const forkOrigins = new Map<string, { signature: string; origin: ForkOrigin | undefined }>();

const forkFileSignature = (path: string): string | undefined => {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return undefined;
  }
};

const entrySignature = (entry: unknown): string | undefined => {
  try {
    return JSON.stringify(entry);
  } catch {
    return undefined;
  }
};

const forkOriginAt = (header: SessionHeader): ForkOrigin | undefined => {
  if (!header.parentSession) return undefined;
  const parentPath = isAbsolute(header.parentSession) ? resolve(header.parentSession) : resolve(process.cwd(), header.parentSession);
  const signature = forkFileSignature(parentPath);
  if (signature === undefined) return undefined;
  const cached = forkOrigins.get(parentPath);
  if (cached?.signature === signature) return cached.origin;
  let origin: ForkOrigin | undefined;
  try {
    const ids = new Set<string>();
    const signatures = new Set<string>();
    for (const rawLine of readFileSync(parentPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.replace(/^\uFEFF/, "").trim();
      if (!line) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (sessionHeader(entry)) continue;
      const parsedSignature = entrySignature(entry);
      if (parsedSignature !== undefined) signatures.add(parsedSignature);
      if (isRecord(entry) && typeof entry.id === "string" && entry.id) ids.add(entry.id);
    }
    if (ids.size > 0 || signatures.size > 0) origin = { ids, signatures };
  } catch {
    origin = undefined;
  }
  forkOrigins.set(parentPath, { signature, origin });
  return origin;
};

const isCopiedForkEntry = (entry: unknown, header: SessionHeader, origin: ForkOrigin | undefined): boolean => {
  if (sessionHeader(entry)) return true;
  if (origin) {
    if (isRecord(entry) && typeof entry.id === "string" && origin.ids.has(entry.id)) return true;
    const signature = entrySignature(entry);
    return signature !== undefined && origin.signatures.has(signature);
  }
  const since = sessionForkTime(header);
  const time = entryTimestamp(entry);
  return since !== undefined && Number.isFinite(time) && time < since;
};

/** Remove session headers and copied parent history when a session was forked from a parent transcript. */
export function sessionTranscriptEntries(entries: Iterable<unknown>, header?: SessionHeader | null): unknown[] {
  const list = Array.from(entries);
  const forkHeader = header ?? firstSessionHeader(list);
  if (!forkHeader?.parentSession) return list;
  const origin = forkOriginAt(forkHeader);
  return list.filter((entry) => !isCopiedForkEntry(entry, forkHeader, origin));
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

export function transcriptTotals(entries: Iterable<unknown>, header?: SessionHeader | null): UsageTotals {
  const totals = emptyTotals();
  for (const entry of sessionTranscriptEntries(entries, header)) {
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

export const isSessionMetrics = (value: unknown): value is SessionMetrics =>
  isRecord(value)
  && finiteAmount(value.elapsed) !== undefined
  && Number.isSafeInteger(value.turns)
  && (value.turns as number) >= 0;

const metricsDataOf = (entry: unknown): SessionMetrics | undefined => {
  if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== METRICS_ENTRY) return undefined;
  const data = entry.data;
  return isSessionMetrics(data) ? data : undefined;
};

export function sessionMetrics(entries: readonly unknown[]): SessionMetrics {
  const scoped = sessionTranscriptEntries(entries);
  let elapsed = 0;
  let turns = 0;
  const tools = new Map<string, { end: number }>();
  let checkpoint = -1;
  for (let index = scoped.length - 1; index >= 0; index--) {
    const data = metricsDataOf(scoped[index]);
    if (data) {
      elapsed = data.elapsed;
      turns = data.turns;
      checkpoint = index;
      break;
    }
  }
  for (let index = checkpoint + 1; index < scoped.length; index++) {
    const entry = scoped[index];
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
  return { elapsed, turns };
}

export interface PersonaState {
  name?: string;
  previousTools?: string[];
  previousModel?: string;
  previousThinking?: ThinkingLevel;
}

export const isPersonaState = (value: unknown): value is PersonaState =>
  isRecord(value)
  && (value.name === undefined || typeof value.name === "string")
  && (value.previousTools === undefined || (isArray(value.previousTools) && value.previousTools.every((tool) => typeof tool === "string")))
  && (value.previousModel === undefined || typeof value.previousModel === "string")
  && (value.previousThinking === undefined || (typeof value.previousThinking === "string" && isThinkingLevel(value.previousThinking)));

export type ChildStatus = "idle" | "running" | "done" | "paused" | "interrupted" | "error";

export interface ChildState {
  id: string;
  parentId: string;
  persona: Persona;
  sessionFile: string;
  status: ChildStatus;
  error?: string;
  model?: string;
  thinking?: ThinkingLevel;
  elapsedMs?: number;
  startedAt?: number;
  finishedAt?: number;
  lastToolAt?: number;
}

export type ChildIndex = Pick<ChildState, "id" | "parentId" | "persona" | "sessionFile">;

const CHILD_STATUSES: ReadonlySet<unknown> = new Set<ChildStatus>(["idle", "running", "done", "paused", "interrupted", "error"]);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isStringArray = (value: unknown): value is string[] =>
  isArray(value) && value.every((item) => typeof item === "string");

const isPersonaValue = (value: unknown): value is Persona =>
  isRecord(value)
  && isNonEmptyString(value.name)
  && typeof value.description === "string"
  && (value.mode === "agent" || value.mode === "subagent" || value.mode === "all")
  && typeof value.prompt === "string"
  && (value.tools === null || isStringArray(value.tools))
  && (value.bash === null || isStringArray(value.bash))
  && (value.model === undefined || typeof value.model === "string")
  && (value.thinking === undefined || (typeof value.thinking === "string" && isThinkingLevel(value.thinking)));

type ChildIdentityRecord = ChildIndex & Partial<ChildState>;

const isChildIdentityRecord = (value: unknown): value is ChildIdentityRecord =>
  isRecord(value)
  && isNonEmptyString(value.id)
  && isNonEmptyString(value.parentId)
  && isNonEmptyString(value.sessionFile)
  && isPersonaValue(value.persona);

const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string";
const optionalThinking = (value: unknown): boolean => value === undefined || (typeof value === "string" && isThinkingLevel(value));
const optionalDuration = (value: unknown): boolean => value === undefined || finiteAmount(value) !== undefined;
const optionalTimestamp = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

export const isChildState = (value: unknown): value is ChildState =>
  isChildIdentityRecord(value)
  && CHILD_STATUSES.has(value.status)
  && optionalString(value.error)
  && optionalString(value.model)
  && optionalThinking(value.thinking)
  && optionalDuration(value.elapsedMs)
  && optionalTimestamp(value.startedAt)
  && optionalTimestamp(value.finishedAt)
  && optionalTimestamp(value.lastToolAt);

export const childIndexOf = (value: unknown): ChildIndex | undefined =>
  isChildIdentityRecord(value)
    ? { id: value.id, parentId: value.parentId, persona: value.persona, sessionFile: value.sessionFile }
    : undefined;
