import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { SessionManager, type CustomEntry, type SessionEntry, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { METRICS_ENTRY, sessionMetrics } from "../session.ts";

const iso = (timestamp: number) => new Date(timestamp).toISOString();

function assistant(timestamp: number, tools: string[] = [], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant", timestamp, stopReason, api: "openai-completions", provider: "openai", model: "fixture",
    content: tools.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })),
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function tool(toolCallId: string, timestamp = 0): ToolResultMessage {
  return { role: "toolResult", toolCallId, timestamp, toolName: "bash", content: [], isError: false };
}

function entry(message: SessionMessageEntry["message"], timestamp: number | string): SessionMessageEntry {
  return {
    type: "message", id: `${message.role}-${timestamp}`, parentId: null,
    timestamp: typeof timestamp === "number" ? iso(timestamp) : timestamp, message,
  };
}

function checkpoint(data: unknown, timestamp = 0, customType = METRICS_ENTRY): CustomEntry {
  return { type: "custom", id: `checkpoint-${timestamp}`, parentId: null, timestamp: iso(timestamp), customType, data };
}

test("empty histories and histories without assistants have no working time or turns", () => {
  assert.equal(METRICS_ENTRY, "piutify.session-metrics");
  assert.deepEqual(sessionMetrics([]), { elapsed: 0, turns: 0 });
  assert.deepEqual(sessionMetrics([
    entry({ role: "user", content: "waiting", timestamp: 0 }, 0),
    entry(tool("unrelated"), 100_000),
    { type: "session_info", id: "name", parentId: null, timestamp: iso(200_000), name: "renamed" },
  ]), { elapsed: 0, turns: 0 });
});

test("historical windows count every assistant, including errors and aborts, and exclude idle time", () => {
  assert.deepEqual(sessionMetrics([
    entry({ role: "user", content: "question", timestamp: 0 }, 0),
    entry(assistant(1000), 2500),
    checkpoint({ elapsed: 999_999, turns: 999 }, 50_000, "other-extension"),
    entry(assistant(100_000, [], "error"), 101_000),
    entry({ role: "user", content: "retry", timestamp: 110_000 }, 110_000),
    entry(assistant(200_000, [], "aborted"), 202_500),
    { type: "session_info", id: "name", parentId: null, timestamp: iso(900_000), name: "idle" },
  ]), { elapsed: 5000, turns: 3 });
});

test("parallel tools extend their assistant once to the latest matching entry timestamp", () => {
  assert.deepEqual(sessionMetrics([
    entry(assistant(1000, ["a", "b"], "toolUse"), 2000),
    entry(tool("a", 900_000), 3000),
    entry(tool("b", 0), 6000),
    entry(tool("a"), 5000),
    entry(tool("unrelated"), 100_000),
    entry(assistant(200_000), 201_000),
  ]), { elapsed: 6000, turns: 2 });
});

test("tool IDs retain their own assistant window across subsequent assistant entries", () => {
  assert.deepEqual(sessionMetrics([
    entry(assistant(1000, ["a"]), 2000),
    entry(assistant(3000, ["b"]), 4000),
    entry(tool("a"), 5000),
    entry(tool("b"), 6000),
  ]), { elapsed: 7000, turns: 2 });
});

test("the latest valid checkpoint replaces earlier estimates and only subsequent work is added", () => {
  assert.deepEqual(sessionMetrics([
    entry(assistant(1000, ["old"]), 2000),
    checkpoint({ elapsed: 10_000, turns: 7 }, 3000),
    entry(assistant(4000), 5000),
    checkpoint({ elapsed: 250.5, turns: 2 }, 6000),
    entry(tool("old"), 90_000),
    entry(assistant(100_000, ["new"]), 101_000),
    checkpoint({ elapsed: -1, turns: 3 }, 102_000),
    entry(tool("new"), 103_000),
    checkpoint({ elapsed: 999_999, turns: 999 }, 104_000, "other-extension"),
  ]), { elapsed: 3250.5, turns: 3 });
});

test("invalid checkpoints neither hide history nor supersede a valid checkpoint", () => {
  const invalid: unknown[] = [
    undefined, null, false, 1, "metrics", [], {}, { elapsed: 1 }, { turns: 1 },
    ...[-1, NaN, Infinity, -Infinity, "1", null].map((elapsed) => ({ elapsed, turns: 1 })),
    ...[-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null].map((turns) => ({ elapsed: 1, turns })),
  ];
  for (const [index, data] of invalid.entries()) {
    const history = [entry(assistant(1000), 2000), checkpoint(data, 3000), entry(assistant(10_000), 10_500)];
    assert.deepEqual(sessionMetrics(history), { elapsed: 1500, turns: 2 }, `fallback case ${index}`);
    assert.deepEqual(sessionMetrics([checkpoint({ elapsed: 125, turns: 4 }), ...history]),
      { elapsed: 1625, turns: 6 }, `checkpoint case ${index}`);
  }
  for (const data of [{ elapsed: 0, turns: 0 }, { elapsed: 0.5, turns: Number.MAX_SAFE_INTEGER }]) {
    assert.deepEqual(sessionMetrics([entry(assistant(0), 1000), checkpoint(data, 2000)]), data);
  }
  assert.deepEqual(sessionMetrics([{
    type: "custom_message", id: "display", parentId: null, timestamp: iso(0), customType: METRICS_ENTRY,
    content: "not a checkpoint", display: false, details: { elapsed: 1000, turns: 10 },
  }]), { elapsed: 0, turns: 0 });
});

test("invalid timestamps cannot poison totals and negative spans clamp to zero", () => {
  for (const start of [NaN, Infinity, -Infinity, "1000" as unknown as number]) {
    assert.deepEqual(sessionMetrics([
      entry(assistant(start, ["call"]), 2000), entry(tool("call"), 3000),
    ]), { elapsed: 0, turns: 1 });
  }
  for (const timestamp of ["invalid", "", "999999999999999999999"]) {
    assert.deepEqual(sessionMetrics([entry(assistant(1000), timestamp)]), { elapsed: 0, turns: 1 });
    assert.deepEqual(sessionMetrics([
      entry(assistant(1000, ["call"]), 2000), entry(tool("call"), timestamp),
    ]), { elapsed: 1000, turns: 1 });
  }
  assert.deepEqual(sessionMetrics([
    entry(assistant(3000, ["call"]), 2000),
    entry(tool("call"), 2500),
    entry(tool("call"), 4000),
    entry(assistant(6000), 5000),
  ]), { elapsed: 1000, turns: 2 });
  assert.deepEqual(sessionMetrics([
    entry(assistant(1000, ["call"]), "invalid"), entry(tool("call"), 3000),
  ]), { elapsed: 2000, turns: 1 });
});

test("restoration never mutates entries, checkpoint data, or message content", () => {
  const data = Object.freeze({ elapsed: 50, turns: 2 });
  const history: readonly SessionEntry[] = Object.freeze([
    Object.freeze(checkpoint(data)),
    Object.freeze(entry(assistant(1000, ["call"]), 2000)),
    Object.freeze(entry(tool("call"), 3000)),
  ]);
  const original = structuredClone(history);
  const result = sessionMetrics(history);
  assert.deepEqual(result, { elapsed: 2050, turns: 3 });
  result.elapsed = 0;
  result.turns = 0;
  assert.deepEqual(history, original);
});

test("real session files roundtrip checkpoints and restore later work without counting idle metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "piutify-metrics-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const manager = SessionManager.create(root, root);
  manager.appendMessage({ role: "user", content: "question", timestamp: 0 });
  manager.appendMessage(assistant(1000));
  const saved = { elapsed: 5432.5, turns: 9 };
  manager.appendCustomEntry(METRICS_ENTRY, saved);
  const file = manager.getSessionFile();
  assert.ok(file);
  const reopened = SessionManager.open(file, root);
  assert.deepEqual(sessionMetrics(reopened.getEntries()), saved);

  t.mock.timers.tick(8000);
  reopened.appendMessage(assistant(9000, ["call"], "toolUse"));
  t.mock.timers.tick(2000);
  reopened.appendMessage(tool("call", 11_000));
  t.mock.timers.tick(600_000);
  reopened.appendSessionInfo("idle rename");
  assert.deepEqual(sessionMetrics(SessionManager.open(file, root).getEntries()), { elapsed: 8432.5, turns: 10 });
});

test("all branches contribute and the latest checkpoint can be outside the current branch", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const manager = SessionManager.inMemory();
  const root = manager.appendMessage({ role: "user", content: "question", timestamp: 0 });
  manager.appendMessage(assistant(1000));
  t.mock.timers.tick(8000);
  const abandoned = manager.appendMessage(assistant(8000));
  manager.branch(root);
  t.mock.timers.tick(10_000);
  manager.appendMessage(assistant(17_000));
  assert.deepEqual(sessionMetrics(manager.getEntries()), { elapsed: 6000, turns: 3 });
  assert.deepEqual(sessionMetrics(manager.getBranch()), { elapsed: 3000, turns: 1 });

  manager.branch(abandoned);
  manager.appendCustomEntry(METRICS_ENTRY, { elapsed: 6543, turns: 2 });
  manager.branch(root);
  t.mock.timers.tick(10_000);
  manager.appendMessage(assistant(28_000));
  assert.deepEqual(sessionMetrics(manager.getEntries()), { elapsed: 8543, turns: 3 });
  assert.deepEqual(sessionMetrics(manager.getBranch()), { elapsed: 2000, turns: 1 });
});
