import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  RuntimeScope,
  SessionFacts,
  createRuntime,
  createSessionRuntime,
  sealRuntime,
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

test("managerless contexts share one lifecycle key, keep the fallback stable, and clear prior session metadata", async () => {
  const { pi, emit } = fakePi();
  const facts = new SessionFacts(pi);
  const entries = [{ type: "message", timestamp: new Date(1200).toISOString(), message: { role: "assistant", timestamp: 1000 } }];
  const manager = makeManager(() => entries);
  const started = makeContext(manager);
  await emit("session_start", {}, started);
  const initial = facts.identity();
  assert.match(initial.key, /^id:session-1$/);
  assert.equal(facts.snapshot().sessionId, "session-1");
  assert.equal(facts.snapshot().sessionName, "topic");
  assert.equal(facts.snapshot().sessionFile, "/tmp/session.jsonl");
  assert.equal(facts.snapshot().sessionDir, "/tmp");

  await emit("before_agent_start", { messageType: "user" }, makeContext(manager));
  assert.deepEqual(facts.identity(), initial, "a fresh wrapper for the same session manager keeps identity current");

  facts.setContext(makeContext(undefined, { cwd: "/tmp/new-project" }));
  const firstEmpty = facts.identity();
  assert.notEqual(firstEmpty.key, initial.key);
  assert.ok(firstEmpty.generation > initial.generation);
  assert.equal(facts.isCurrent(initial), false);
  assert.equal(facts.isCurrent(firstEmpty), true);
  assert.equal(facts.snapshot().sessionId, "");
  assert.equal(facts.snapshot().sessionName, "");
  assert.equal(facts.snapshot().sessionFile, undefined);
  assert.equal(facts.snapshot().sessionDir, "");
  assert.equal(facts.snapshot().cwd, "/tmp/new-project");

  facts.setContext(makeContext(undefined));
  const secondEmpty = facts.identity();
  assert.deepEqual(secondEmpty, firstEmpty, "fresh managerless wrappers must not churn identity");
  assert.equal(facts.isCurrent(firstEmpty), true);
  assert.equal(facts.snapshot().cwd, "/tmp/project");
  facts.dispose();
});

test("session_tree advances identity, refreshes branch context and metrics, and resets the prompt", async () => {
  const { pi, emit } = fakePi();
  const runtime = createRuntime(pi);
  const branchA: unknown[] = [{ type: "message", timestamp: new Date(1200).toISOString(), message: { role: "assistant", timestamp: 1000 } }];
  const branchB: unknown[] = [
    { type: "message", timestamp: new Date(11_000).toISOString(), message: { role: "assistant", timestamp: 10_000 } },
  ];
  const checkpoint = { type: "custom", customType: METRICS_ENTRY, data: { elapsed: 500, turns: 3 } };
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
  entries = [...branchA, checkpoint];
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

test("session_tree leaves active run accounting and its settlement checkpoint intact", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { pi, emit } = fakePi();
  const runtime = createRuntime(pi);
  const ctx = makeContext(makeManager(() => []));
  await emit("session_start", {}, ctx);
  await emit("agent_start", {}, ctx);
  t.mock.timers.tick(50);
  assert.equal(runtime.facts.snapshot().working, true);
  assert.equal(runtime.facts.snapshot().elapsedMs, 50);
  await emit("session_tree", { newLeafId: null, oldLeafId: null }, ctx);
  assert.equal(runtime.facts.snapshot().working, true, "tree navigation must not cancel the active run window");
  let checkpoint: boolean | undefined;
  runtime.facts.on("agent_settled", (event) => { checkpoint = event.checkpoint; });
  t.mock.timers.tick(25);
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(checkpoint, true, "the next settlement still persists a checkpoint");
  assert.equal(runtime.facts.snapshot().working, false);
  assert.equal(runtime.facts.snapshot().elapsedMs, 75);
  await emit("session_shutdown", {}, ctx);
});

test("RuntimeScope completes async disposers one at a time in reverse registration order", async () => {
  const scope = new RuntimeScope();
  const order: string[] = [];
  let resourceOpen = true;
  scope.onDispose(async () => {
    order.push("owner:start");
    await Promise.resolve();
    resourceOpen = false;
    order.push("owner:end");
  });
  scope.onDispose(async () => {
    order.push("consumer:start");
    await Promise.resolve();
    assert.equal(resourceOpen, true, "the consumer finishes before the owner begins teardown");
    order.push("consumer:end");
  });
  await scope.dispose();
  assert.deepEqual(order, ["consumer:start", "consumer:end", "owner:start", "owner:end"]);
});

test("sealing a runtime places scope disposal after domain handlers even before session_start", async () => {
  const { pi, emit, on } = fakePi();
  const runtime = createRuntime(pi);
  const order: string[] = [];
  on("session_shutdown", () => { order.push("domain"); });
  runtime.scope.onDispose(() => { order.push("scope"); });
  sealRuntime(runtime);
  await emit("session_shutdown", {});
  assert.deepEqual(order, ["domain", "scope"]);
});

test("reasonless session_shutdown still disposes the runtime scope", async () => {
  const { pi, emit } = fakePi();
  const runtime = createRuntime(pi);
  const ctx = makeContext(makeManager(() => []));
  const order: string[] = [];
  runtime.scope.onDispose(() => { order.push("scope"); });
  await emit("session_start", {}, ctx);
  await emit("session_shutdown", {}, ctx);
  assert.deepEqual(order, ["scope"]);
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
