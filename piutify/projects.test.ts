import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { type FSWatcher } from "node:fs";
import promises, { mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { restoreBuiltinMocks } from "../tests/support.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withFileLock } from "../storage.ts";
import { trackSidebarChild, type SidebarProject, type SidebarSession } from "./projects.ts";
import { context, fixture, hash, json, rows, transcript, type Fixture } from "../tests/projects-fixture.ts";

async function record(f: Fixture, id: string, options: {
  cwd: string; updatedAt: number; pid?: number; running?: string; file?: string;
  result?: { state: "done" | "failed"; completion: string; updatedAt: number };
}) {
  const pid = options.pid ?? process.pid;
  const value = { owner: "fixture", name: id, ...options, pid, id: `${pid}:${id}` };
  const path = join(f.root, "sessions", `${hash(value.id)}.json`);
  await json(path, value);
  return { path, value };
}

function onlyRow(projects: SidebarProject[]): SidebarSession {
  const result = rows(projects);
  assert.equal(result.length, 1);
  return result[0]!;
}

function monitor(t: TestContext, root: string) {
  const reads = t.mock.method(promises, "readFile");
  const scans = t.mock.method(promises, "readdir");
  const watches = t.mock.method(fs, "watch");
  restoreBuiltinMocks(t);
  return {
    reads: () => reads.mock.calls.map((call) => call.arguments[0]).filter((path): path is string => typeof path === "string" && path.startsWith(root)),
    scans: () => scans.mock.calls.map((call) => call.arguments[0]).filter((path): path is string => typeof path === "string" && path.startsWith(root)),
    watch: watches,
    watchers: () => watches.mock.calls.map((call) => call.result as FSWatcher),
  };
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 3000;
  while (!await check()) {
    assert.ok(performance.now() < deadline, "the directory watch must invalidate the cached data");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function replace(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp`;
  await json(temporary, value);
  await rename(temporary, path);
}

test("idle metadata stays under piutify; unread completions survive idle, close, and reload", async (t) => {
  const f = await fixture(t);
  const config = join(f.agent, "golden-ratio", "config.json");
  await json(config, { piutify: { enabled: true }, other: { untouched: true } });
  const store = f.create();
  const cwd = join(f.agent, "work");
  const file = join(f.agent, "current.jsonl");
  const ctx = context(cwd, "session", { name: "a task", file });
  await store.enter(ctx);
  assert.deepEqual(rows(await store.read()), []);
  assert.equal((await readdir(join(f.root, "sessions"))).length, 1);
  await store.update(undefined, ctx);
  assert.deepEqual(rows(await store.read()), []);
  await store.update("running", ctx);
  const running = onlyRow(await store.read());
  assert.equal(running.id, `${process.pid}:session`);
  assert.equal(running.name, "a task");
  assert.equal(running.file, file);
  assert.equal(running.state, "running");
  assert.equal(running.completion, undefined);
  await store.update("done", ctx);
  const done = onlyRow(await store.read());
  assert.equal(done.state, "done");
  assert.ok(done.completion);
  assert.ok(done.updatedAt > running.updatedAt);
  await store.update(undefined, ctx);
  await store.close();
  assert.deepEqual(onlyRow(await store.read()), done);

  const reloaded = f.create(f.root);
  await reloaded.enter(ctx);
  assert.equal(onlyRow(await reloaded.read()).completion, done.completion);
  await reloaded.update("running", ctx);
  assert.equal(onlyRow(await reloaded.read()).state, "running");
  await reloaded.close();
  assert.equal(onlyRow(await reloaded.read()).completion, done.completion, "close retains the previous unread completion");
  await reloaded.viewed(done);
  assert.deepEqual(rows(await f.create().read()), []);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), { piutify: { enabled: true }, other: { untouched: true } });
});

for (const state of ["done", "failed"] as const) {
  test(`${state} results expire after 30 seconds across cached reads, idle updates, and reloads`, async (t) => {
    const f = await fixture(t);
    const writer = f.create();
    const viewer = f.create();
    const file = join(f.agent, "saved.jsonl");
    const ctx = context(join(f.agent, "work"), "current", { file });
    await writer.update("running", ctx);
    t.mock.timers.tick(60_000);
    assert.equal(onlyRow(await viewer.read()).state, "running", "running sessions do not expire");
    await writer.update(state, ctx);
    const result = onlyRow(await viewer.read());
    assert.equal(result.state, state);

    t.mock.timers.tick(29_999);
    await writer.update(undefined, ctx);
    assert.deepEqual(onlyRow(await viewer.read()), result, "idle updates do not extend the result lifetime");
    const reloaded = f.create();
    assert.deepEqual(onlyRow(await reloaded.read()), result);

    t.mock.timers.tick(1);
    assert.deepEqual(rows(await viewer.read()), [], "cached results expire at exactly 30 seconds");
    assert.deepEqual(rows(await writer.read()), [], "local results expire too");
    const expired = await reloaded.read();
    assert.deepEqual(rows(expired), []);
    assert.equal(expired[0]?.cwd, ctx.cwd, "expiry retains the recent project");
    assert.equal(expired[0].file, file, "expiry retains the saved transcript link");
    assert.deepEqual(rows(await f.create().read()), [], "reload does not revive expired results");

    await writer.update(state, ctx);
    const next = onlyRow(await writer.read());
    assert.equal(next.state, state);
    assert.notEqual(next.completion, result.completion, "new completions remain visible after an older result expires");
  });
}

test("returns six most recent projects plus every older project with running or unread sessions", async (t) => {
  const f = await fixture(t);
  const directories = Array.from({ length: 10 }, (_, index) => join(f.agent, `work-${index}`));
  await Promise.all(directories.map((cwd, index) => json(join(f.root, "projects", `${index}.json`), { cwd, updatedAt: (index + 1) * 100 })));
  await record(f, "running", { cwd: directories[0]!, updatedAt: 100, running: "live-run" });
  await record(f, "done", { cwd: directories[1]!, updatedAt: 200, result: { state: "done", completion: "done", updatedAt: 200 } });
  await record(f, "failed", { cwd: directories[2]!, updatedAt: 300, result: { state: "failed", completion: "failed", updatedAt: 300 } });
  await record(f, "idle", { cwd: directories[3]!, updatedAt: 400 });
  const store = f.create();
  const projects = await store.read();
  assert.deepEqual(projects.map((project) => project.cwd), [9, 8, 7, 6, 5, 4, 2, 1, 0].map((index) => directories[index]));
  assert.deepEqual(rows(projects).map((session) => session.state), ["failed", "done", "running"]);
  await Promise.all(rows(projects).map((session) => store.viewed(session)));
  assert.deepEqual((await store.read()).map((project) => project.cwd), [9, 8, 7, 6, 5, 4, 0].map((index) => directories[index]));
});

test("tracked child runs appear under their cwd project without replacing preview metadata", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.agent, "shared-project");
  const parentFile = join(f.agent, "parent.jsonl");
  const childFile = join(f.agent, "child.jsonl");
  await record(f, "parent", { cwd, file: parentFile, updatedAt: 100 });
  const track = trackSidebarChild({ parentId: "parent", childId: "worker", cwd, name: "worker", file: childFile });
  await track("running");
  const projects = await f.create().read();
  const project = projects.find((candidate) => candidate.cwd === cwd)!;
  assert.equal(project.file, parentFile, "the child transcript never replaces the project preview file");
  assert.equal(project.updatedAt, 100, "the child record never replaces project metadata activity");
  const row = onlyRow(projects);
  assert.equal(row.id, `${process.pid}:subagent:parent:worker`);
  assert.equal(row.cwd, cwd);
  assert.equal(row.name, "worker");
  assert.equal(row.file, childFile);
  assert.equal(row.child, true);
  assert.equal(row.state, "running");
});

test("tracked child lifecycle is transient, owner-fenced, and clears without clobbering siblings", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.agent, "work");
  const file = join(f.agent, "child.jsonl");
  const viewer = f.create();
  const options = { parentId: "parent", cwd, name: "a", file };
  const first = trackSidebarChild({ ...options, childId: "a" });
  await first("running");
  assert.equal(onlyRow(await viewer.read()).state, "running");
  const replacement = trackSidebarChild({ ...options, childId: "a" });
  await replacement("running");
  await first(undefined);
  await first("failed");
  assert.equal(onlyRow(await viewer.read()).state, "running", "a late owner cannot clear or finish the newer run");

  const sibling = trackSidebarChild({ parentId: "parent", childId: "b", cwd, name: "b", file: join(f.agent, "b.jsonl") });
  await sibling("running");
  await replacement("done");
  const current = rows(await viewer.read());
  assert.deepEqual(current.map((row) => [row.name, row.state]).sort(), [["a", "done"], ["b", "running"]], "siblings do not clobber each other");
  const done = current.find((row) => row.name === "a")!;
  assert.ok(done.completion);
  await viewer.viewed(done);
  assert.deepEqual(rows(await viewer.read()).map((row) => row.name), ["b"], "existing viewed acknowledgements clear child completions");
  await sibling("failed");
  const failed = onlyRow(await viewer.read());
  assert.equal(failed.state, "failed");
  await viewer.viewed(failed);
  assert.deepEqual(rows(await viewer.read()), []);

  const clearedPath = join(f.root, "sessions", `${hash(`${process.pid}:subagent:parent:c`)}.json`);
  const cleared = trackSidebarChild({ ...options, childId: "c" });
  await cleared("running");
  assert.equal(onlyRow(await viewer.read()).state, "running");
  await cleared(undefined);
  assert.deepEqual(await viewer.read(), [], "cancel/pause/shutdown clears the running row and its placeholder project");
  assert.equal(await readFile(clearedPath, "utf8").catch(() => undefined), undefined, "clearing removes the owned child record");
});

test("groups Windows cwd spelling variants and orders sessions by activity", async (t) => {
  const f = await fixture(t);
  await record(f, "old", { cwd: "C:\\Work\\Repo\\", updatedAt: 100, result: { state: "done", completion: "old", updatedAt: 100 } });
  await record(f, "live", { cwd: "c:/work/repo/./", updatedAt: 200, running: "run" });
  await record(f, "new", { cwd: "C:\\WORK\\other\\..\\REPO", updatedAt: 300, result: { state: "failed", completion: "new", updatedAt: 300 } });
  await record(f, "unc-old", { cwd: "\\\\SERVER\\Share\\Project\\", updatedAt: 400 });
  await record(f, "unc-new", { cwd: "//server/share/project", updatedAt: 500 });
  const projects = await f.create().read();
  assert.equal(projects.length, 2);
  assert.deepEqual(projects[1]!.sessions.map((session) => session.name), ["new", "live", "old"]);
  assert.equal(projects[1]!.updatedAt, 300);
});

test("acknowledges only the captured completion even when a newer completion races with viewing", async (t) => {
  const f = await fixture(t);
  const writer = f.create();
  const viewer = f.create();
  const ctx = context(join(f.agent, "work"));
  await writer.enter(ctx);
  await writer.update("done", ctx);
  const old = onlyRow(await viewer.read());
  await writer.update("running", ctx);
  await writer.update("done", ctx);
  const newer = onlyRow(await viewer.read());
  assert.notEqual(newer.completion, old.completion);
  const acknowledgement = viewer.viewed(old);
  old.id = "mutated after call";
  old.completion = newer.completion;
  await Promise.all([acknowledgement, writer.update("failed", ctx)]);
  const latest = onlyRow(await viewer.read());
  assert.equal(latest.state, "failed");
  assert.notEqual(latest.completion, newer.completion);
  await viewer.viewed(newer);
  assert.equal(onlyRow(await f.create().read()).completion, latest.completion);
  await viewer.viewed(latest);
  assert.deepEqual(rows(await f.create().read()), []);
  await writer.update("done", ctx);
  assert.notEqual(onlyRow(await viewer.read()).completion, latest.completion);
});

test("copies context metadata before awaiting and drains queued changes before closing", async (t) => {
  const f = await fixture(t);
  const store = f.create();
  let valid = true;
  const check = () => { assert.ok(valid, "the outgoing context must not be read after replacement"); };
  const ctx = {
    get cwd() { check(); return join(f.agent, "work"); },
    get sessionManager() {
      check();
      return {
        getSessionId() { check(); return "outgoing"; }, getSessionName() { check(); return "captured"; },
        getSessionFile() { check(); return undefined; }, getSessionDir() { check(); return ""; },
      };
    },
  } as unknown as ExtensionContext;
  const pending = [store.enter(ctx), store.update("running", ctx), store.update("done", ctx)];
  valid = false;
  const closing = store.close();
  assert.equal(store.close(), closing);
  await Promise.all([...pending, closing]);
  const result = onlyRow(await store.read());
  assert.equal(result.name, "captured");
  assert.equal(result.file, undefined, "ephemeral sessions have no navigation file");
  assert.equal(result.state, "done");
  await store.enter(ctx);
  await store.update("running", ctx);
  assert.deepEqual(onlyRow(await store.read()), result);
});

test("session switches stop the old running flag and preserve unread results", async (t) => {
  const f = await fixture(t);
  const store = f.create();
  const first = context(join(f.agent, "first"), "first");
  const second = context(join(f.agent, "second"), "second");
  await store.update("done", first);
  const done = onlyRow(await store.read());
  await store.update("running", first);
  t.mock.timers.tick(1);
  await store.enter(second);
  await store.update("running", second);
  assert.deepEqual(rows(await store.read()).map((session) => session.state), ["running", "done"]);
  await store.close();
  assert.equal(onlyRow(await store.read()).completion, done.completion);
});

test("a replaced writer cannot overwrite or stop the new runtime's record", async (t) => {
  const f = await fixture(t);
  const old = f.create();
  const ctx = context(join(f.agent, "work"));
  await old.update("done", ctx);
  const completion = onlyRow(await old.read()).completion;
  await old.update("running", ctx);
  const replacement = f.create();
  await replacement.enter(ctx);
  assert.equal(onlyRow(await replacement.read()).completion, completion);
  await replacement.update("running", ctx);
  await Promise.all([old.update("failed", ctx), old.enter(ctx), old.close()]);
  assert.equal(onlyRow(await replacement.read()).state, "running");
  assert.equal((await readdir(join(f.root, "sessions"))).length, 1, "one record per pid and session");
  await replacement.close();
  assert.equal(onlyRow(await replacement.read()).completion, completion);
});

test("checks real pid liveness and durably fails a dead running record without recreating unread state", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child, "spawn");
  assert.ok(child.pid);
  const cwd = join(f.agent, "work");
  const saved = await record(f, "shared-id", { cwd, pid: child.pid, updatedAt: 200, running: "orphan-run" });
  await record(f, "shared-id", { cwd, updatedAt: 100, running: "our-run" });
  const viewer = f.create();
  const live = rows(await viewer.read());
  assert.equal(live.length, 2, "the same session id in two processes remains distinct");
  assert.ok(live.every((session) => session.state === "running"));
  t.mock.timers.tick(60_000);
  child.kill();
  await exited;
  const result = rows(await viewer.read());
  const failed = result.find((session) => session.id === saved.value.id)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.completion, "failed:orphan-run");
  assert.equal(failed.updatedAt, Date.now(), "crash expiry starts at detection, not at the last running update");
  const stored = JSON.parse(await readFile(saved.path, "utf8"));
  assert.equal(stored.running, undefined);
  assert.equal(stored.result.state, "failed");
  assert.equal(stored.result.completion, failed.completion);
  const restarted = f.create();
  assert.equal(rows(await restarted.read()).find((session) => session.id === failed.id)!.completion, failed.completion);
  await viewer.viewed(failed);
  assert.deepEqual(rows(await restarted.read()).map((session) => session.state), ["running"]);
  assert.deepEqual(rows(await f.create().read()).map((session) => session.state), ["running"]);
});

test("dead running records older than a day survive as unread failures until a day after detection", async (t) => {
  const stale = 24 * 60 * 60 * 1000;
  const f = await fixture(t);
  const cwd = join(f.agent, "work");
  const saved = await record(f, "dead", { cwd, pid: 2_147_483_646, updatedAt: 100, running: "old-run" });
  const store = f.create();
  t.mock.timers.tick(stale + 1_000);
  const failed = onlyRow(await store.read());
  assert.equal(failed.state, "failed");
  assert.equal(failed.completion, "failed:old-run");
  assert.equal(failed.updatedAt, Date.now());
  const stored = JSON.parse(await readFile(saved.path, "utf8"));
  assert.equal(stored.updatedAt, Date.now());
  assert.equal(stored.result.updatedAt, Date.now());
  t.mock.timers.tick(stale + 1);
  assert.deepEqual(rows(await store.read()), []);
  assert.deepEqual((await readdir(join(f.root, "sessions"))).filter((name) => name.endsWith(".json")), []);
});

test("future session and project timestamps clamp to the observation time without pinning order", async (t) => {
  const stale = 24 * 60 * 60 * 1000;
  const f = await fixture(t);
  const now = Date.now();
  const huge = now + stale * 10;
  const cwd = join(f.agent, "future");
  const saved = await record(f, "future", {
    cwd, updatedAt: huge, result: { state: "done", completion: "future", updatedAt: huge },
  });
  const projectCwd = join(f.agent, "future-project");
  const projectPath = join(f.root, "projects", `${hash(projectCwd)}.json`);
  await json(projectPath, { cwd: projectCwd, updatedAt: huge });
  const store = f.create();
  const projects = await store.read();
  const session = rows(projects).find((candidate) => candidate.id === saved.value.id)!;
  assert.equal(session.state, "done");
  assert.equal(session.updatedAt, now);
  const stored = JSON.parse(await readFile(saved.path, "utf8"));
  assert.equal(stored.updatedAt, now);
  assert.equal(stored.result.updatedAt, now);
  const project = projects.find((candidate) => candidate.cwd === projectCwd)!;
  assert.equal(project.updatedAt, now);
  assert.equal(JSON.parse(await readFile(projectPath, "utf8")).updatedAt, now);
});

test("ignores malformed metadata, wrong types, invalid pids and mismatched acknowledgement markers", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.agent, "valid");
  const good = await record(f, "valid", { cwd, updatedAt: 100, result: { state: "done", completion: "exact", updatedAt: 100 } });
  const invalid: unknown[] = [
    null, [], 42, "text", { ...good.value, cwd: "relative" }, { ...good.value, updatedAt: null },
    { ...good.value, pid: 0, id: "0:valid" }, { ...good.value, pid: 1.5, id: "1.5:valid" },
    { ...good.value, pid: 2 ** 32, id: `${2 ** 32}:valid` },
    { ...good.value, id: "wrong-pid:valid" }, { ...good.value, name: 7 }, { ...good.value, file: false },
    { ...good.value, owner: null }, { ...good.value, running: 42 },
    { ...good.value, child: { parentId: "parent", childId: "child" } },
    { ...good.value, result: { state: "idle", completion: "bad", updatedAt: 100 } },
    { ...good.value, result: { state: "done", updatedAt: 100 } },
  ];
  await rm(good.path);
  const store = f.create();
  for (const [index, value] of invalid.entries()) {
    const id = value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : `bad-${index}`;
    const path = join(f.root, "sessions", `${hash(id)}.json`);
    await json(path, value);
    assert.deepEqual(await store.read(), [], `invalid record ${index} is rejected even under its expected filename`);
    await rm(path);
  }
  await json(good.path, {
    ...good.value,
    result: { ...good.value.result, id: "imposter", name: [], cwd: "relative", file: 42 },
  });
  await writeFile(join(f.root, "sessions", "torn.json"), '{"id":');
  await writeFile(join(f.root, "sessions", "ignored.json.tmp"), JSON.stringify(good.value));
  await mkdir(join(f.root, "sessions", "directory.json"));
  await json(join(f.root, "projects", "bad.json"), { cwd, updatedAt: "yesterday" });
  await json(join(f.root, "projects", "bad-file.json"), { cwd: join(f.agent, "bad"), updatedAt: 200, file: {} });
  await json(join(f.root, "acks", `${hash(`${good.value.id}\0exact`)}.json`), { id: good.value.id, completion: "different" });
  const result = await store.read();
  assert.equal(result.length, 1);
  assert.equal(onlyRow(result).completion, "exact");
  assert.equal(onlyRow(result).id, good.value.id);
  assert.equal(onlyRow(result).cwd, cwd);
  assert.equal(onlyRow(result).name, "valid");
  assert.equal(onlyRow(result).file, undefined);
  await store.viewed(onlyRow(result));
  assert.deepEqual(rows(await f.create().read()), []);
});

test("returned data is detached and current in-memory state survives failed metadata writes", async (t) => {
  const f = await fixture(t);
  const blocked = join(f.agent, "blocked");
  await writeFile(blocked, "not a directory");
  const store = f.create(blocked);
  const ctx = context(join(f.agent, "work"));
  await assert.rejects(store.update("running", ctx));
  const running = onlyRow(await store.read());
  assert.equal(running.state, "running");
  running.name = "changed by a caller";
  assert.equal(onlyRow(await store.read()).name, "current");
  await assert.rejects(store.update("done", ctx));
  const done = onlyRow(await store.read());
  assert.equal(done.state, "done");
  await store.close();
  assert.equal(onlyRow(await store.read()).completion, done.completion);
});

test("bootstraps newest session headers by mtime on first read and caches project metadata thereafter", async (t) => {
  const f = await fixture(t);
  const directory = join(f.agent, "sessions", "--project--");
  const cwd = join(f.agent, "historical-project");
  const store = f.create();
  await store.enter(context(join(f.agent, "current")));
  assert.deepEqual(await readdir(f.root), ["sessions"], "enter does no historical discovery");
  await transcript(directory, "z-older.jsonl", join(f.agent, "wrong-older-cwd"), 100000);
  const newest = await transcript(directory, "a-newer.jsonl", cwd, 200000);
  const large = await open(newest, "r+");
  try { await large.truncate(32 * 1024 * 1024); } finally { await large.close(); }
  await utimes(newest, 200, 200);
  const initial = await store.read();
  const historical = initial.find((project) => project.cwd === cwd)!;
  assert.equal(historical.file, newest);
  assert.equal(historical.updatedAt, 200000);
  assert.deepEqual(historical.sessions, [], "a header provides no completion evidence");
  assert.ok(!initial.some((project) => project.cwd.endsWith("wrong-older-cwd")));
  assert.equal((await readdir(join(f.root, "projects"))).length, 1);

  await rm(directory, { recursive: true });
  const later = join(f.agent, "added-later");
  await transcript(join(f.agent, "sessions", "--later--"), "later.jsonl", later, 300000);
  assert.deepEqual(await store.read(), initial, "polling neither rescans history nor loses cached projects");
  const restarted = await f.create().read();
  assert.ok(restarted.some((project) => project.cwd === cwd), "cached project metadata survives a new instance");
  assert.ok(restarted.some((project) => project.cwd === later), "a new instance bootstraps once again");
});

test("includes external current sessionDir and skips the child subagent tree and nested bootstrap directories", async (t) => {
  const f = await fixture(t);
  const external = join(f.agent, "external");
  const externalCwd = join(f.agent, "external-project");
  const externalFile = await transcript(external, "external.jsonl", externalCwd, 100000);
  const childDirectory = join(f.agent, "golden-ratio", "subagents", "parent");
  const childCwd = join(f.agent, "child-project");
  await transcript(childDirectory, "child.jsonl", childCwd, 200000);
  await transcript(join(f.agent, "sessions", "subagents", "nested"), "nested.jsonl", join(f.agent, "nested-project"), 300000);
  const store = f.create();
  await store.enter(context(externalCwd, "external", { directory: external }));
  await store.enter(context(join(f.agent, "main"), "main", { directory: childDirectory }));
  const projects = await store.read();
  assert.equal(projects.find((project) => project.cwd === externalCwd)!.file, externalFile);
  assert.ok(!projects.some((project) => project.cwd === childCwd || project.cwd.endsWith("nested-project")));
  assert.deepEqual(rows(projects), []);
});

test("rejects corrupt, oversized and non-session historical headers without parsing later transcript entries", async (t) => {
  const f = await fixture(t);
  const base = join(f.agent, "sessions");
  const validCwd = join(f.agent, "valid-history");
  await transcript(join(base, "valid"), "valid.jsonl", validCwd, 100000, "");
  const header = JSON.stringify({ type: "session", id: "hidden", cwd: join(f.agent, "hidden"), timestamp: "2026-01-01T00:00:00Z" });
  const contents = [
    "not json\n" + header, " ".repeat(4096) + header + "\n", "[]\n" + header,
    JSON.stringify({ type: "message", id: "wrong", cwd: validCwd }) + "\n" + header,
    JSON.stringify({ type: "session", id: "wrong", cwd: 42, timestamp: "2026-01-01" }),
    JSON.stringify({ type: "session", id: "wrong", cwd: validCwd, timestamp: "not a date" }),
  ];
  await Promise.all(contents.map(async (content, index) => {
    const directory = join(base, `invalid-${index}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "invalid.jsonl"), content);
  }));
  const projects = await f.create().read();
  assert.deepEqual(projects.map((project) => project.cwd), [validCwd]);
  assert.deepEqual(rows(projects), []);
});

test("unchanged polls reuse session JSON and missing acknowledgements; only dirty files are parsed", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.agent, "work");
  const saved = await Promise.all(Array.from({ length: 60 }, (_, index) => record(f, `session-${index}`, {
    cwd, updatedAt: index + 1, result: { state: "done", completion: `completion-${index}`, updatedAt: index + 1 },
  })));
  const io = monitor(t, f.root);
  const store = f.create();
  assert.equal(rows(await store.read()).length, 60);
  assert.equal(io.reads().length, 60);
  const scans = io.scans().length;
  for (let index = 0; index < 4; index++) assert.equal(rows(await store.read()).length, 60);
  assert.equal(io.reads().length, 60, "known missing acknowledgement markers are cached too");
  assert.equal(io.scans().length, scans, "unchanged polls do not rescan the directory");

  const changed = saved[12]!;
  await replace(changed.path, { ...changed.value, name: "updated externally", updatedAt: 100 });
  await eventually(async () => rows(await store.read()).some((session) => session.name === "updated externally"));
  assert.deepEqual(io.reads().slice(60), [changed.path]);
  for (const watcher of io.watchers()) watcher.emit("change", "rename", null);
  await store.read();
  assert.equal(io.reads().length, 61, "an unnamed event rescans metadata without reparsing unchanged JSON");
  await rm(changed.path);
  await eventually(async () => rows(await store.read()).length === 59);
  assert.equal(io.reads().length, 61, "deletions do not reread other records");
  const added = await record(f, "added", { cwd, updatedAt: 101, running: "new-run" });
  await eventually(async () => rows(await store.read()).some((session) => session.name === "added"));
  assert.deepEqual(io.reads().slice(61), [added.path]);
});

test("cross-process acknowledgement changes invalidate both missing and present marker caches", async (t) => {
  const f = await fixture(t);
  const saved = await record(f, "unread", {
    cwd: join(f.agent, "work"), updatedAt: 100, result: { state: "done", completion: "exact", updatedAt: 100 },
  });
  const io = monitor(t, f.root);
  const store = f.create();
  const session = onlyRow(await store.read());
  const initial = io.reads().length;
  for (let index = 0; index < 3; index++) assert.equal(onlyRow(await store.read()).completion, "exact");
  assert.equal(io.reads().length, initial);
  const marker = join(f.root, "acks", `${hash(`${saved.value.id}\0exact`)}.json`);
  await replace(marker, { id: session.id, completion: session.completion });
  await eventually(async () => rows(await store.read()).length === 0);
  assert.deepEqual(io.reads().slice(initial), [marker]);
  await replace(marker, { id: session.id, completion: "wrong completion" });
  await eventually(async () => rows(await store.read()).length === 1);
  assert.deepEqual(io.reads().slice(initial), [marker, marker]);
  await replace(marker, { id: session.id, completion: session.completion });
  await eventually(async () => rows(await store.read()).length === 0);
  await rm(marker);
  await eventually(async () => rows(await store.read()).length === 1);
  const settled = io.reads().length;
  for (let index = 0; index < 3; index++) await store.read();
  assert.equal(io.reads().length, settled);
});

test("watch failures fall back to directory metadata without polling every session JSON", async (t) => {
  const f = await fixture(t);
  const saved = await Promise.all(Array.from({ length: 20 }, (_, index) => record(f, `session-${index}`, {
    cwd: join(f.agent, "work"), updatedAt: index + 1, running: `run-${index}`,
  })));
  const io = monitor(t, f.root);
  io.watch.mock.mockImplementation(() => { throw new Error("watch unavailable"); });
  const store = f.create();
  assert.equal(rows(await store.read()).length, 20);
  const initial = io.reads().length;
  const scans = io.scans().length;
  for (let index = 0; index < 3; index++) await store.read();
  assert.equal(io.reads().length, initial);
  assert.equal(io.scans().length, scans);
  const changed = saved[4]!;
  await replace(changed.path, { ...changed.value, name: "changed without a watcher" });
  assert.ok(rows(await store.read()).some((session) => session.name === "changed without a watcher"));
  assert.deepEqual(io.reads().slice(initial), [changed.path]);
});

test("watcher errors can recover on read; close releases every watcher once and never restarts them", async (t) => {
  const f = await fixture(t);
  const io = monitor(t, f.root);
  const store = f.create();
  await store.read();
  assert.equal(io.watchers().length, 2);
  const first = io.watchers()[0]!;
  const firstClose = t.mock.method(first, "close");
  first.emit("error", new Error("watch interrupted"));
  assert.equal(firstClose.mock.callCount(), 1);
  await store.read();
  assert.equal(io.watchers().length, 3);
  const active = io.watchers().slice(1).map((watcher) => t.mock.method(watcher, "close"));
  const closing = store.close();
  assert.equal(store.close(), closing);
  await closing;
  assert.ok(active.every((close) => close.mock.callCount() === 1));
  for (const watcher of io.watchers()) {
    watcher.emit("error", new Error("late watch error"));
    watcher.emit("change", "rename", null);
  }
  await store.read();
  assert.equal(io.watchers().length, 3);
  assert.equal(firstClose.mock.callCount(), 1);
  assert.ok(active.every((close) => close.mock.callCount() === 1));
});

for (const operation of ["enter", "read"] as const) {
  test(`close during ${operation} directory startup cannot install a late watcher`, async (t) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { started = resolve; });
    t.after(release);
    const f = await fixture(t);
    const nativeMkdir = promises.mkdir;
    t.mock.method(promises, "mkdir", async (...args: Parameters<typeof nativeMkdir>) => {
      if (String(args[0]) === join(f.root, "sessions")) {
        started();
        await gate;
      }
      return nativeMkdir(...args);
    });
    const io = monitor(t, f.root);
    const store = f.create();
    const pending = operation === "enter" ? store.enter(context(join(f.agent, "work"))) : store.read();
    await starting;
    const closing = store.close();
    release();
    await Promise.all([pending, closing]);
    await store.read();
    assert.equal(io.watchers().length, 0);
    assert.equal(store.close(), closing);
  });
}

function waitForOutput(child: ReturnType<typeof spawn>, marker: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let text = "";
    const cleanup = (): void => {
      child.stdout!.off("data", onData);
      child.off("exit", onExit);
    };
    const onData = (chunk: Buffer): void => {
      text += chunk.toString();
      if (!text.includes(marker)) return;
      cleanup();
      resolve();
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(new Error(`child exited ${code} before ${JSON.stringify(marker)}: ${text}`));
    };
    child.stdout!.on("data", onData);
    child.on("exit", onExit);
  });
}

test("same-session enter is idempotent and rename preserves lifecycle state from the latest record", async (t) => {
  const f = await fixture(t);
  const store = f.create();
  const file = join(f.agent, "saved.jsonl");
  const cwd = join(f.agent, "work");
  const ctx = context(cwd, "session", { name: "before", file });
  await store.enter(ctx);
  const path = join(f.root, "sessions", `${hash(`${process.pid}:session`)}.json`);
  const entered = JSON.parse(await readFile(path, "utf8"));
  t.mock.timers.tick(10);
  await store.enter(ctx);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), entered, "a repeat enter for the same session does not rewrite the record");
  await store.update("running", ctx);
  const running = JSON.parse(await readFile(path, "utf8"));
  assert.ok(running.running);
  await replace(path, {
    ...running,
    name: "external",
    updatedAt: running.updatedAt + 50,
    result: { state: "failed", completion: "external-completion", updatedAt: running.updatedAt + 50 },
  });
  await store.rename(context(cwd, "session", { name: "after", file }));
  const renamed = JSON.parse(await readFile(path, "utf8"));
  assert.equal(renamed.name, "after");
  assert.equal(renamed.running, running.running);
  assert.equal(renamed.result.completion, "external-completion", "rename merges the latest lifecycle fields under the lock");
  assert.equal(renamed.result.state, "failed");
  assert.equal(renamed.owner, running.owner);
  assert.equal(renamed.file, file);
  assert.equal(renamed.cwd, cwd);
  assert.ok(renamed.updatedAt > running.updatedAt + 50);
  const snapshot = await readFile(path, "utf8");
  t.mock.timers.tick(10);
  await store.rename(context(cwd, "session", { name: "after", file }));
  assert.equal(await readFile(path, "utf8"), snapshot, "renaming to the same name is idempotent");
  await store.close();
  assert.equal(onlyRow(await store.read()).name, "after");
});

test("record updates wait for the cross-process lock and merge another writer's latest state", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const store = f.create();
  const cwd = join(f.agent, "work");
  const file = join(f.agent, "saved.jsonl");
  const ctx = context(cwd, "shared", { name: "task", file });
  await store.enter(ctx);
  const recordPath = join(f.root, "sessions", `${hash(`${process.pid}:shared`)}.json`);
  const lockPath = `${recordPath}.lock`;
  const storage = new URL("../storage.ts", import.meta.url).href;
  const script = `
    import { readFile, rename, writeFile } from "node:fs/promises";
    import { withFileLock } from ${JSON.stringify(storage)};
    process.stdout.write("ready\\n");
    await withFileLock(process.env.LOCK_PATH, async () => {
      const path = process.env.RECORD_PATH;
      const record = JSON.parse(await readFile(path, "utf8"));
      const updated = {
        ...record,
        updatedAt: record.updatedAt + 100,
        result: { state: "done", completion: "external", updatedAt: record.updatedAt + 100 },
      };
      const temporary = path + ".tmp";
      await writeFile(temporary, JSON.stringify(updated));
      await rename(temporary, path);
      process.stdout.write("locked\\n");
      await new Promise((resolve) => process.stdin.once("data", resolve));
    });
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, LOCK_PATH: lockPath, RECORD_PATH: recordPath },
  });
  const errors: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString()));
  try {
    await waitForOutput(child, "ready\n");
    await waitForOutput(child, "locked\n");
    let settled = false;
    const update = store.update("running", ctx).then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(settled, false, "the update waits while another process holds the record lock");
    assert.equal(JSON.parse(await readFile(recordPath, "utf8")).result.completion, "external");
    child.stdin.write("go\n");
    const [code] = await once(child, "exit");
    assert.equal(code, 0, errors.join(""));
    await update;
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    assert.ok(record.running, "the update publishes its running state after acquiring the lock");
    assert.equal(record.result.completion, "external", "the update merges the latest record read under the lock");
    await assert.rejects(stat(lockPath), { code: "ENOENT" });
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
  }
});


test("viewed waits for the acknowledgement lock and preserves another writer's fields", async (t) => {
  const f = await fixture(t);
  const store = f.create();
  const id = `${process.pid}:viewed`;
  const completion = "completion-1";
  const path = join(f.root, "acks", `${hash(`${id}\0${completion}`)}.json`);
  let release!: () => void;
  const locked = new Promise<void>((resolve) => {
    void withFileLock(`${path}.lock`, async () => {
      await writeFile(path, JSON.stringify({ id, completion, preserved: "external" }));
      resolve();
      await new Promise<void>((done) => { release = done; });
    });
  });
  await locked;
  let settled = false;
  const viewed = store.viewed({ id, cwd: f.agent, name: "task", state: "done", completion, updatedAt: 1 }).then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "viewed waits while another writer holds the acknowledgement lock");
  release();
  await viewed;
  const ack = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(ack, { id, completion, preserved: "external" });
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
  await store.close();
});