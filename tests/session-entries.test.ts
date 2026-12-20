import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

test("custom session entries round-trip and validate through main and child readers", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-session-"));
  try {
    const childPersona = parsePersona("worker", "---\nmode: all\ntools: read bash\n---\nCHILD_PERSONA");
    const sessionFile = join(root, "child-a.jsonl");
    const manager = SessionManager.create(root, root);
    manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    const metrics = { elapsed: 1500.5, turns: 4 };
    manager.appendCustomEntry(METRICS_ENTRY, metrics);
    manager.appendCustomEntry(PERSONA_STATE, { name: "writer", previousTools: ["read", "bash"] });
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
    assert.deepEqual(personaData, { name: "writer", previousTools: ["read", "bash"] });
    for (const value of [null, [], "writer", { name: 42 }, { name: "writer", previousTools: "read" }, { name: "writer", previousTools: [1] }]) {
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
      elapsedMs: 25, startedAt: 1000, finishedAt: 1025, lastToolAt: 1010,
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
