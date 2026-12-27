import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { parsePersona } from "../agents/personas.ts";
import { sidebarCost } from "../piutify/sidebar.ts";
import {
  CHILD_STATE,
  METRICS_ENTRY,
  PERSONA_STATE,
  childIndexOf,
  entryUsage,
  isChildState,
  isPersonaState,
  isSessionMetrics,
  isUsageCount,
  isUsageTotals,
  lastCustomEntryData,
  sessionMetrics,
  transcriptTotals,
  type ChildState,
} from "../session.ts";

test("session cost readers agree across message, usage, compaction, and branch-summary entries", () => {
  const usage = (cost: number) => ({
    input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0, totalTokens: 18,
    cost: { total: cost },
  });
  const entries = [
    { type: "message", message: { role: "assistant", provider: "fixture", model: "model-a", usage: usage(1.5), timestamp: 1000 } },
    { type: "message", message: { role: "toolResult", usage: usage(0.25), timestamp: 1000 } },
    { type: "usage", kind: "subagent:child-a", usage: usage(99) },
    { type: "usage", usage: usage(0.5) },
    { type: "compaction", summary: "saved", tokensBefore: 100, usage: usage(0.75) },
    { type: "branch_summary", summary: "branch", usage: usage(0.25) },
    { type: "custom", customType: "fixture", data: {}, usage: usage(50) },
    { type: "message", message: { role: "user", usage: usage(7), timestamp: 1000 } },
    { type: "usage", usage: { input: -1, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cost: { total: Number.POSITIVE_INFINITY } } },
  ] as unknown as SessionEntry[];
  const totals = transcriptTotals(entries);
  assert.deepEqual(totals, {
    input: 50, output: 25, cacheRead: 10, cacheWrite: 5, reasoning: 0, total: 90, cost: 3.25, messages: 1,
  });
  assert.equal(sidebarCost(entries), totals.cost);
  assert.equal(entryUsage(entries[0])?.model, "fixture/model-a");
  assert.equal(entryUsage(entries[2]), undefined, "legacy delegated usage must not be counted twice");
});

test("transcript helpers recompute from their input instead of sharing append-only cache state", () => {
  const usage = (total: number) => ({ type: "usage", usage: { input: total, totalTokens: total, cost: { total: 0 } } });
  const first = usage(10);
  const last = usage(50);
  assert.equal(transcriptTotals([first, usage(100), last]).total, 160);
  assert.equal(transcriptTotals([first, usage(200), last]).total, 260, "different middle entries sharing endpoints must not reuse cached totals");

  const prefix = [
    {
      type: "message", timestamp: new Date(2000).toISOString(),
      message: { role: "assistant", timestamp: 1000, content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }] },
    },
  ];
  const complete = [
    ...prefix,
    { type: "message", timestamp: new Date(3000).toISOString(), message: { role: "toolResult", toolCallId: "a", timestamp: 0 } },
    { type: "message", timestamp: new Date(6000).toISOString(), message: { role: "toolResult", toolCallId: "b", timestamp: 0 } },
  ];
  assert.deepEqual(sessionMetrics(prefix), { elapsed: 1000, turns: 1 });
  assert.deepEqual(sessionMetrics(complete), { elapsed: 5000, turns: 1 }, "warming the cache with a prefix must preserve parallel tool windows");

  const head = { type: "message", timestamp: new Date(0).toISOString(), message: { role: "user", timestamp: 0 } };
  const tail = { type: "message", timestamp: new Date(2000).toISOString(), message: { role: "user", timestamp: 0 } };
  const assistant = { type: "message", timestamp: new Date(1000).toISOString(), message: { role: "assistant", timestamp: 0 } };
  assert.deepEqual(sessionMetrics([head, assistant, tail]), { elapsed: 1000, turns: 1 });
  assert.deepEqual(sessionMetrics([head, usage(1), tail]), { elapsed: 0, turns: 0 }, "a replaced middle entry invalidates the first entry's cached metrics");
});

test("forked transcript totals exclude copied parent history even at equal millisecond timestamps", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-fork-"));
  try {
    const parentDir = join(root, "parent");
    const forkDir = join(root, "fork");
    const parent = SessionManager.create(parentDir, parentDir);
    parent.appendMessage({
      role: "assistant", content: [{ type: "text", text: "parent" }], timestamp: 1_000_000, provider: "p", model: "m", api: "openai-completions",
      stopReason: "stop", usage: {
        input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
      },
    });
    const parentFile = parent.getSessionFile();
    assert.ok(parentFile);
    const fork = SessionManager.forkFrom(parentFile, forkDir, forkDir);
    fork.appendMessage({
      role: "assistant", content: [{ type: "text", text: "child" }], timestamp: 1_000_000, provider: "p", model: "m", api: "openai-completions",
      stopReason: "stop", usage: {
        input: 50, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 50,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      },
    });
    const forkFile = fork.getSessionFile();
    assert.ok(forkFile);
    const lines = (await readFile(forkFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown);
    const totals = transcriptTotals(lines);
    assert.equal(totals.total, 50, "only the child's own usage counts");
    assert.equal(totals.cost, 0.5);
    assert.deepEqual(sessionMetrics(lines), { elapsed: 0, turns: 1 }, "copied parent assistants must not count as child turns");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("custom session entries round-trip and validate through main and child readers", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-session-"));
  try {
    const childPersona = parsePersona("worker", "---\nmode: all\nmodel: fixture/mock\nthinking: high\ntools: read bash\n---\nCHILD_PERSONA");
    const sessionFile = join(root, "child-a.jsonl");
    const manager = SessionManager.create(root, root);
    manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    const metrics = { elapsed: 1500.5, turns: 4 };
    manager.appendCustomEntry(METRICS_ENTRY, metrics);
    manager.appendCustomEntry(PERSONA_STATE, { name: "writer", previousTools: ["read", "bash"], previousModel: "fixture/base", previousThinking: "high" });
    manager.appendCustomEntry(CHILD_STATE, { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    const file = manager.getSessionFile();
    assert.ok(file);
    const reopened = SessionManager.open(file, root);
    const branch = reopened.getBranch();

    const metricsData = lastCustomEntryData(branch, METRICS_ENTRY);
    assert.equal(isSessionMetrics(metricsData), true);
    assert.deepEqual(metricsData, metrics);
    assert.deepEqual(sessionMetrics(branch), metrics);
    for (const value of [null, [], "metrics", { elapsed: -1, turns: 2 }, { elapsed: 5, turns: 1.5 }, { elapsed: "5", turns: 2 }]) {
      assert.equal(isSessionMetrics(value), false);
    }
    reopened.appendCustomEntry(METRICS_ENTRY, { elapsed: -1, turns: 99 });
    assert.deepEqual(sessionMetrics(reopened.getBranch()), metrics, "malformed checkpoints fall back to the last valid checkpoint");

    const personaData = lastCustomEntryData(branch, PERSONA_STATE);
    assert.equal(isPersonaState(personaData), true);
    assert.deepEqual(personaData, { name: "writer", previousTools: ["read", "bash"], previousModel: "fixture/base", previousThinking: "high" });
    for (const value of [
      null, [], "writer", { name: 42 }, { name: "writer", previousTools: "read" }, { name: "writer", previousTools: [1] },
      { name: "writer", previousModel: 42 }, { name: "writer", previousThinking: "loud" }, { name: "writer", previousThinking: 1 },
    ]) {
      assert.equal(isPersonaState(value), false);
    }
    assert.equal(isPersonaState({}), true);
    reopened.appendCustomEntry(PERSONA_STATE, { name: 42 });
    assert.equal(isPersonaState(lastCustomEntryData(reopened.getBranch(), PERSONA_STATE)), false, "the main reader rejects a malformed persona state");

    const childEntry = lastCustomEntryData(branch, CHILD_STATE);
    assert.deepEqual(childIndexOf(childEntry), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    assert.equal(isChildState(childEntry), false, "parent branches persist only the child index");

    const childFull: ChildState = {
      id: "a", parentId: "parent", persona: childPersona, sessionFile, status: "done",
      model: "fixture/model-a", thinking: "high", elapsedMs: 25, startedAt: 1000, finishedAt: 1025, lastToolAt: 1010,
    };
    const childManager = SessionManager.create(root, join(root, "subagents"));
    childManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    childManager.appendCustomEntry(CHILD_STATE, childFull);
    const childFile = childManager.getSessionFile();
    assert.ok(childFile);
    const storedChild = lastCustomEntryData(SessionManager.open(childFile, join(root, "subagents")).getBranch(), CHILD_STATE);
    assert.equal(isChildState(storedChild), true);
    assert.deepEqual(storedChild, childFull);
    assert.deepEqual(childIndexOf(storedChild), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    for (const value of [
      null, "child", {},
      { id: 1, parentId: "parent", persona: childPersona, sessionFile, status: "done" },
      { id: "a", parentId: 2, persona: childPersona, sessionFile, status: "done" },
      { id: "a", parentId: "parent", persona: {}, sessionFile, status: "done" },
      { id: "a", parentId: "parent", persona: childPersona, status: "done" },
    ]) {
      assert.equal(isChildState(value), false);
      assert.equal(childIndexOf(value), undefined);
    }
    const missingStatus = { id: "a", parentId: "parent", persona: childPersona, sessionFile };
    assert.equal(isChildState(missingStatus), false);
    assert.deepEqual(childIndexOf(missingStatus), { id: "a", parentId: "parent", persona: childPersona, sessionFile });
    assert.equal(isChildState({ ...childFull, status: "unknown" }), false);
    for (const malformed of [
      { ...childFull, persona: { name: "reader" } },
      { ...childFull, persona: { ...childPersona, tools: "read" } },
      { ...childFull, persona: { ...childPersona, model: 42 } },
      { ...childFull, persona: { ...childPersona, thinking: "loud" } },
      { ...childFull, model: 42 },
      { ...childFull, thinking: "loud" },
      { ...childFull, thinking: 1 },
      { ...childFull, elapsedMs: "25" },
      { ...childFull, startedAt: "1000" },
      { ...childFull, error: 42 },
      { ...childFull, id: "" },
      { ...childFull, parentId: " " },
      { ...childFull, sessionFile: "" },
    ]) {
      assert.equal(isChildState(malformed), false);
    }
    assert.equal(childIndexOf({ id: "a", parentId: "parent", persona: { name: "reader" }, sessionFile }), undefined);
    for (const malformed of [
      { total: Number.NaN, cost: 1, messages: 1 },
      { total: 1, cost: Number.POSITIVE_INFINITY, messages: 1 },
      { total: 1, cost: 1, messages: -1 },
    ]) {
      assert.equal(isUsageCount(malformed), false);
      assert.equal(isUsageTotals({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, reasoning: 1, ...malformed }), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
