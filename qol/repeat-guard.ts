import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_EXCERPT_CHARS = 500;
const WHITESPACE = /\s/;

function canonicalDigest(value: unknown): string {
  const hash = createHash("sha256");
  const write = (item: unknown): void => {
    if (item === null || typeof item !== "object") {
      hash.update(typeof item === "bigint"
        ? item.toString()
        : typeof item === "string" || typeof item === "number" || typeof item === "boolean"
          ? JSON.stringify(item)
          : "null");
      return;
    }
    if (Array.isArray(item)) {
      hash.update("[");
      for (let index = 0; index < item.length; index++) {
        if (index > 0) hash.update(",");
        if (index in item) write(item[index]);
      }
      hash.update("]");
      return;
    }
    const record = item as Record<string, unknown>;
    hash.update("{");
    let first = true;
    for (const key of Object.keys(record).sort()) {
      const field = record[key];
      if (field === undefined) continue;
      if (!first) hash.update(",");
      first = false;
      hash.update(JSON.stringify(key));
      hash.update(":");
      write(field);
    }
    hash.update("}");
  };
  write(value);
  return hash.digest("hex");
}

function failureExcerpt(content: readonly { type: string; text?: string }[]): string {
  const chars: string[] = [];
  let started = false;
  let seen = 0;
  let trimmedLength = 0;
  const consume = (text: string): boolean => {
    for (let index = 0; index < text.length; index++) {
      const char = text[index]!;
      const whitespace = WHITESPACE.test(char);
      if (!started) {
        if (whitespace) continue;
        started = true;
      }
      seen++;
      if (seen <= MAX_EXCERPT_CHARS) chars.push(char);
      if (!whitespace) {
        trimmedLength = seen;
        if (trimmedLength > MAX_EXCERPT_CHARS) return false;
      }
    }
    return true;
  };
  let firstBlock = true;
  for (const block of content) {
    if (block.type !== "text" || block.text === undefined) continue;
    if (!firstBlock && !consume("\n")) break;
    firstBlock = false;
    if (!consume(block.text)) break;
  }
  if (trimmedLength === 0) return "(no error text)";
  const text = chars.slice(0, MAX_EXCERPT_CHARS).join("");
  return seen > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...` : text.slice(0, trimmedLength);
}

interface ToolOutcome {
  toolName: string;
  input: unknown;
  content: readonly { type: string; text?: string }[];
  isError: boolean;
}

interface PendingCall {
  outcome?: ToolOutcome;
  settled: boolean;
}

function callKey(toolName: string, input: unknown): string {
  return `${toolName}\0${canonicalDigest(input)}`;
}

/** Block immediate retries of an identical tool call after it failed. */
export function registerRepeatGuard(pi: ExtensionAPI, enabled: () => boolean = () => true) {
  let failure: readonly [key: string, excerpt: string] | undefined;
  let batch: PendingCall[] = [];
  let byId = new Map<string, PendingCall>();
  let usingExecutionStarts = false;

  const reset = () => {
    failure = undefined;
    batch = [];
    byId = new Map();
    usingExecutionStarts = false;
  };
  const active = () => {
    if (enabled()) return true;
    reset();
    return false;
  };
  const apply = (outcome: ToolOutcome) => {
    failure = outcome.isError
      ? [callKey(outcome.toolName, outcome.input), failureExcerpt(outcome.content)]
      : undefined;
  };
  const flush = () => {
    const settled = batch;
    batch = [];
    byId = new Map();
    for (const call of settled) if (call.outcome) apply(call.outcome);
  };
  const register = (toolCallId: string): PendingCall => {
    let call = byId.get(toolCallId);
    if (!call) {
      call = { settled: false };
      byId.set(toolCallId, call);
      batch.push(call);
    }
    return call;
  };
  const settle = (toolCallId: string, outcome?: ToolOutcome) => {
    const call = byId.get(toolCallId);
    if (!call || call.settled) return;
    call.settled = true;
    call.outcome = outcome;
    if (batch.every((entry) => entry.settled)) flush();
  };

  pi.on("input", reset);
  pi.on("tool_execution_start", (event) => {
    if (!active()) return;
    usingExecutionStarts = true;
    register(event.toolCallId);
  });
  pi.on("tool_execution_end", (event) => {
    if (!active()) return;
    // Immediate/blocked calls never reach tool_result; settle them without changing the guard.
    settle(event.toolCallId);
  });
  pi.on("tool_result", (event) => {
    if (!active()) return;
    const outcome: ToolOutcome = {
      toolName: event.toolName,
      input: event.input,
      content: event.content,
      isError: event.isError,
    };
    if (!byId.has(event.toolCallId)) {
      apply(outcome);
      return;
    }
    settle(event.toolCallId, outcome);
  });
  pi.on("tool_call", (event) => {
    if (!active()) return;
    const key = callKey(event.toolName, event.input);
    if (failure && key === failure[0]) {
      return {
        block: true,
        reason: `The same ${event.toolName} call with identical arguments already failed. Previous error:\n${failure[1]}\nChange the arguments or approach before retrying.`,
      };
    }
    // Real hosts announce calls with tool_execution_start before tool_call; synthetic
    // callers may only emit tool_call. Register the latter so parallel results still order.
    if (!usingExecutionStarts) register(event.toolCallId);
    return undefined;
  });
  return { reset };
}
