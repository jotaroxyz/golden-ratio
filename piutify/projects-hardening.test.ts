import assert from "node:assert/strict";
import fsp, { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { restoreBuiltinMocks } from "../tests/support.ts";
import { context, fixture, hash, rows, transcript } from "../tests/projects-fixture.ts";

test("close drains a queued agent_start update and releases its running record", async (t) => {
  const f = await fixture(t, "piutify-projects-hardening-");
  const store = f.create();
  const ctx = context(join(f.agent, "work"), "queued");
  const update = store.update("running", ctx);
  const closing = store.close();
  await Promise.all([update, closing]);
  const path = join(f.root, "sessions", `${hash(`${process.pid}:queued`)}.json`);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.running, undefined, "the queued running record is released when close drains the queue");
  assert.deepEqual(rows(await f.create().read()), [], "no phantom running session survives the restart");
});

test("restart discovers a newer transcript added beside a cached known file", async (t) => {
  const f = await fixture(t, "piutify-projects-hardening-");
  const directory = join(f.agent, "sessions", "--project--");
  const firstCwd = join(f.agent, "first-project");
  const secondCwd = join(f.agent, "second-project");
  const firstFile = await transcript(directory, "first.jsonl", firstCwd, 100000, "");
  const first = f.create();
  await first.enter(context(join(f.agent, "current")));
  const initial = await first.read();
  assert.ok(initial.some((project) => project.cwd === firstCwd && project.file === firstFile));
  await readFile(firstFile);

  const secondFile = await transcript(directory, "second.jsonl", secondCwd, 200000, "");
  const restarted = await f.create().read();
  const discovered = restarted.find((project) => project.cwd === secondCwd);
  assert.ok(discovered, "a newer transcript in the same directory is discovered on restart");
  assert.equal(discovered.file, secondFile);
  assert.equal(discovered.updatedAt, 200000);
});

test("future timestamp normalization settles the local record after a clock step back", async (t) => {
  const f = await fixture(t, "piutify-projects-hardening-");
  const store = f.create();
  const cwd = join(f.agent, "work");
  const ctx = context(cwd, "future");
  await store.update("done", ctx);
  const id = `${process.pid}:future`;
  const path = join(f.root, "sessions", `${hash(id)}.json`);

  const renames = t.mock.method(fsp, "rename");
  restoreBuiltinMocks(t);

  t.mock.timers.setTime(100);
  const first = await store.read();
  assert.equal(rows(first).length, 1);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(stored.updatedAt, 100);
  assert.equal(stored.result.updatedAt, 100);
  const local = (store as unknown as { sessions: Map<string, { updatedAt: number }> }).sessions.get(id);
  assert.equal(local?.updatedAt, 100, "normalized record replaces the stale local record");

  const writes = renames.mock.callCount();
  await store.read();
  assert.equal(renames.mock.callCount(), writes, "subsequent polls do not rewrite the normalized record");
});
