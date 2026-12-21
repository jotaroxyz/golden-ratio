import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  SessionFacts,
  createRuntime,
  createSessionRuntime,
  type PluginRuntime,
  type SessionBranchResetEvent,
  type SessionRuntime,
} from "../session-facts.ts";
import { METRICS_ENTRY } from "../session.ts";

type FakeHandler = (event: unknown, ctx: unknown) => void | Promise<void>;

function fakePi() {
  const handlers = new Map<string, FakeHandler[]>();
  const on = (event: string, handler: FakeHandler): (() => void) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    };
  };
  const pi = {
    on,
    getThinkingLevel: () => "high",
    getActiveTools: () => ["read"],
    setActiveTools: (_tools: readonly string[]) => {},
  };
  const emit = async (event: string, payload: unknown, ctx?: ExtensionContext): Promise<void> => {
    for (const handler of [...(handlers.get(event) ?? [])]) await handler(payload, ctx);
  };
  return { pi: pi as unknown as ExtensionAPI, emit, on };
}

function makeManager(entries: () => unknown[], branch: () => unknown[] = entries) {
  return {
    getSessionId: () => "session-1",
    getSessionName: () => "topic",
    getSessionFile: () => "/tmp/session.jsonl",
    getSessionDir: () => "/tmp",
    getEntries: entries,
    getBranch: branch,
  };
}

function makeContext(sessionManager: unknown, overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    mode: "tui",
    cwd: "/tmp/project",
    sessionManager,
    model: { id: "model-a", provider: "provider-a" },
    thinkingLevel: "high",
    ...overrides,
  } as unknown as ExtensionContext;
}

test("distinct managerless contexts get stable keys and advance identity generation", async () => {
  const { pi, emit } = fakePi();
  const facts = new SessionFacts(pi);
  const entries = [{ type: "message", timestamp: new Date(1200).toISOString(), message: { role: "assistant", timestamp: 1000 } }];
  const manager = makeManager(() => entries);
  const started = makeContext(manager);
  await emit("session_start", {}, started);
  const initial = facts.identity();
  assert.match(initial.key, /^id:session-1$/);

  await emit("before_agent_start", { messageType: "user" }, makeContext(manager));
  assert.deepEqual(facts.identity(), initial, "a fresh wrapper for the same session manager keeps identity current");

  facts.setContext(makeContext(undefined));
  const firstEmpty = facts.identity();
  assert.notEqual(firstEmpty.key, initial.key);
  assert.ok(firstEmpty.generation > initial.generation);
  assert.equal(facts.isCurrent(initial), false);
  assert.equal(facts.isCurrent(firstEmpty), true);

  facts.setContext(makeContext(undefined));
  const secondEmpty = facts.identity();
  assert.notEqual(secondEmpty.key, firstEmpty.key);
  assert.ok(secondEmpty.generation > firstEmpty.generation);
  assert.equal(facts.isCurrent(firstEmpty), false);
  assert.equal(facts.isCurrent(secondEmpty), true);
  facts.dispose();
});

test("session_tree advances identity, refreshes branch context and metrics, and resets the prompt", async () => {
  const { pi, emit } = fakePi();
  const runtime = createRuntime(pi);
  const branchA: unknown[] = [{ type: "message", timestamp: new Date(1200).toISOString(), message: { role: "assistant", timestamp: 1000 } }];
  const branchB: unknown[] = [{ type: "custom", customType: METRICS_ENTRY, data: { elapsed: 500, turns: 3 } }];
  let entries = branchA;
  let branch = branchA;
  const manager = makeManager(() => entries, () => branch);
  const first = makeContext(manager);
  await emit("session_start", {}, first);
  assert.equal(runtime.facts.snapshot().turns, 1);
  assert.equal(runtime.facts.snapshot().elapsedMs, 200);

  let promptResets = 0;
  const reset = runtime.prompt.reset.bind(runtime.prompt);
  runtime.prompt.reset = () => {
    promptResets++;
    reset();
  };
  const before = runtime.facts.identity();
  const branchEvents: SessionBranchResetEvent[] = [];
  const treeEvents: SessionBranchResetEvent[] = [];
  runtime.facts.on("branch_reset", (event) => { branchEvents.push(event); });
  runtime.facts.on("session_tree", (event) => { treeEvents.push(event); });

  branch = branchB;
  entries = [...branchA, ...branchB];
  const next = makeContext(manager, { model: { id: "model-b", provider: "provider-b" }, thinkingLevel: "low" });
  const summaryEntry = { id: "summary-b", parentId: "a", timestamp: "2026-01-01T00:00:00.000Z", type: "branch_summary", summary: "summary" };
  await emit("session_tree", { newLeafId: "b", oldLeafId: "a", summaryEntry }, next);

  const [branchEvent] = branchEvents;
  assert.ok(branchEvent);
  assert.equal(treeEvents.length, 1);
  assert.equal(branchEvent.ctx, next);
  assert.equal(branchEvent.newLeafId, "b");
  assert.equal(branchEvent.oldLeafId, "a");
  assert.deepEqual(branchEvent.summaryEntry, summaryEntry);
  assert.equal(promptResets, 1);
  assert.equal(runtime.facts.context(), next);
  assert.equal(runtime.facts.snapshot().turns, 3);
  assert.equal(runtime.facts.snapshot().elapsedMs, 500);
  assert.equal(runtime.facts.snapshot().modelId, "model-b");
  assert.equal(runtime.facts.snapshot().thinking, "low");
  const after = runtime.facts.identity();
  assert.equal(after.key, before.key);
  assert.ok(after.generation > before.generation);
  assert.equal(runtime.facts.isCurrent(before), false);
  assert.equal(runtime.facts.isCurrent(after), true);
  await emit("session_shutdown", { reason: "quit" }, next);
});

test("emit isolates synchronous and asynchronous listener failures and aggregates them", async () => {
  const { pi, emit } = fakePi();
  const facts = new SessionFacts(pi);
  const ctx = makeContext(makeManager(() => []));
  await emit("session_start", {}, ctx);
  const calls: string[] = [];
  const syncError = new Error("sync failure");
  const asyncError = new Error("async failure");
  facts.on("input", () => {
    calls.push("sync-throw");
    throw syncError;
  });
  facts.on("input", () => { calls.push("sync-ok"); });
  facts.on("input", async () => {
    calls.push("async-throw");
    await Promise.resolve();
    throw asyncError;
  });
  facts.on("input", async () => {
    calls.push("async-ok");
    await Promise.resolve();
  });

  await assert.rejects(emit("input", { source: "interactive" }, ctx), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [syncError, asyncError]);
    assert.match(error.message, /sync failure/);
    assert.match(error.message, /async failure/);
    return true;
  });
  assert.deepEqual(calls, ["sync-throw", "sync-ok", "async-throw", "async-ok"]);
  facts.dispose();
});

for (const [name, build] of [
  ["createSessionRuntime", createSessionRuntime],
  ["createRuntime", createRuntime],
] as const) {
  test(`${name} disposes its scope after session_shutdown domain handlers, exactly once`, async () => {
    const { pi, emit, on } = fakePi();
    const runtime: SessionRuntime | PluginRuntime = build(pi);
    const order: string[] = [];
    runtime.facts.on("session_shutdown", () => { order.push("facts"); });
    on("session_shutdown", () => { order.push("domain"); });
    runtime.scope.onDispose(() => { order.push("scope"); });
    const ctx = makeContext(makeManager(() => []));
    await emit("session_start", {}, ctx);
    await emit("session_shutdown", { reason: "quit" }, ctx);
    assert.deepEqual(order, ["facts", "domain", "scope"]);
    await emit("session_shutdown", { reason: "quit" }, ctx);
    assert.equal(order.filter((entry) => entry === "scope").length, 1);
  });
}
