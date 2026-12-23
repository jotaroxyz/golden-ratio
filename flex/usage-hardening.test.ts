import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createUsageStore } from "./usage.ts";
import { aggregate, aggregateLight } from "./usage-aggregate.ts";
import { parseSessionBuffer, parseSessionFile, type FileRecord } from "./usage-parser.ts";
import { buildSessionReview, type SessionSummary } from "./session-stats.ts";
import type { UsageTotals } from "../session.ts";

const tempDirs: string[] = [];
after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tmp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "usage-hardening-"));
	tempDirs.push(dir);
	return dir;
};

const usage = (overrides: Record<string, unknown> = {}) => ({
	input: 100,
	output: 50,
	cacheRead: 25,
	cacheWrite: 5,
	reasoning: 10,
	totalTokens: 180,
	cost: { total: 0.02 },
	...overrides,
});

const sessionLine = (id: string, timestamp: string, total: number) => [
	JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/x" }),
	JSON.stringify({
		type: "message",
		id: "a1",
		timestamp,
		message: { role: "assistant", provider: "p", model: "m", usage: usage({ totalTokens: total, cost: { total: 0.01 } }) },
	}),
].join("\n");

const parsedTotal = (parsed: { days: Record<string, UsageTotals> }) =>
	Object.values(parsed.days).reduce((sum, bucket) => sum + bucket.total, 0);

test("prototype-named models, tools, stops, and projects stay own keys without polluting Object.prototype", async () => {
	const before = Object.getOwnPropertyDescriptors(Object.prototype);
	const time = new Date().toISOString();
	const names = ["__proto__", "constructor", "prototype"];
	const lines = [JSON.stringify({ type: "session", version: 3, id: "proto", timestamp: time, cwd: "/x" })];
	for (const [index, name] of names.entries()) {
		lines.push(JSON.stringify({
			type: "message",
			id: `a${index}`,
			timestamp: time,
			message: {
				role: "assistant",
				provider: "",
				model: name,
				stopReason: name,
				usage: usage({ totalTokens: 10, cost: { total: 0.01 } }),
				content: [{ type: "toolCall", name, arguments: {} }],
			},
		}));
		lines.push(JSON.stringify({
			type: "message",
			id: `r${index}`,
			timestamp: time,
			message: { role: "toolResult", toolName: name, isError: false, durationMs: 5, content: [] },
		}));
	}
	const text = `${lines.join("\n")}\n`;
	const parsed = parseSessionBuffer(Buffer.from(text));
	for (const name of names) {
		const model = parsed.models[name];
		assert.ok(Object.hasOwn(parsed.models, name));
		assert.equal(model?.total, 10);
		const tool = parsed.tools[name];
		assert.ok(Object.hasOwn(parsed.tools, name));
		assert.ok(tool);
		assert.equal(tool.calls, 1);
		assert.equal(tool.durationMs, 5);
		assert.ok(Object.hasOwn(parsed.stops, name));
		assert.equal(parsed.stops[name], 1);
	}

	const root = await tmp();
	const cachePath = join(root, "proto-cache.json");
	await writeFile(join(root, "proto.jsonl"), text);
	const stats = await createUsageStore({ dirs: () => [root], cachePath, maxAgeMs: 0 }).get();
	const cached = await createUsageStore({ dirs: () => [root], cachePath, maxAgeMs: 0 }).get();
	for (const result of [stats, cached]) {
		for (const name of names) {
			assert.ok(Object.hasOwn(result.models, name));
			assert.equal(result.models[name]?.total, 10);
			assert.ok(result.modelsByPeriod);
			assert.ok(Object.hasOwn(result.modelsByPeriod.allTime, name));
		}
	}

	const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10, cost: 0.01, messages: 1 };
	const now = Date.now();
	const session: SessionSummary = {
		id: "proto2",
		project: "__proto__",
		label: "ctor",
		startedAt: now - 1000,
		endedAt: now,
		totals,
		models: Object.fromEntries(names.map((name) => [name, { total: 10, cost: 0.01, messages: 1 }])),
		tools: Object.fromEntries(names.map((name) => [name, { calls: 1, errors: 0, durationMs: 5 }])),
		stops: Object.fromEntries(names.map((name) => [name, 1])),
		userMessages: 1,
		assistantMs: 0,
		longestRun: 1,
		peakContext: 0,
		compactions: 0,
		assistantOutput: true,
		activeDays: 1,
	};
	const review = buildSessionReview([session]);
	assert.equal(review.scopes.allTime.projects.some((project) => project.label === "ctor"), true);
	assert.equal(review.scopes.allTime.tools.length, 3);
	assert.equal(review.scopes.allTime.models.length, 3);
	assert.equal(review.scopes.allTime.stops.length, 3);

	const record: FileRecord = {
		size: 1,
		mtimeMs: now,
		project: "__proto__",
		projectLabel: "weird",
		events: [{ time: now, model: "__proto__", totals }],
		session,
	};
	const aggregated = aggregate([record], 1, now);
	assert.ok(Object.hasOwn(aggregated.models, "__proto__"));
	assert.equal(aggregated.models["__proto__"]?.total, 10);
	assert.ok(Object.hasOwn(aggregated.modelsByPeriod.allTime, "__proto__"));
	assert.ok(Object.hasOwn(aggregated.projects, "__proto__"));
	const weirdsProject = aggregated.projects["__proto__"];
	assert.ok(weirdsProject);
	assert.equal(weirdsProject.total, 10);
	assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
	for (const key of ["total", "cost", "messages", "calls", "errors", "durationMs", "input", "output", "cacheRead", "cacheWrite", "reasoning"]) {
		assert.equal(Object.hasOwn(Object.prototype, key), false, `Object.prototype.${key} polluted`);
	}
});

const largeTimestamp = new Date(Date.now() - 60_000).toISOString();
const largeLine = (id: string, total: number, padding: number, usageLast: boolean) => {
	const message: Record<string, unknown> = { role: "assistant", provider: "p", model: "m" };
	const payload = usage({ totalTokens: total, cost: { total: 0 } });
	if (!usageLast) message.usage = payload;
	message.content = [{ type: "text", text: "x".repeat(padding) }];
	if (usageLast) message.usage = payload;
	return JSON.stringify({ type: "message", id, timestamp: largeTimestamp, message });
};
const largeSessionText = (middleTotal: number, append = false) => {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "large", timestamp: largeTimestamp, cwd: "/x" }),
		largeLine("l1", 100, 70 * 1024, false),
		largeLine("l2", middleTotal, 40 * 1024, true),
		largeLine("l3", 300, 120 * 1024, false),
	];
	if (append) lines.push(largeLine("l4", 333, 200, false));
	return `${lines.join("\n")}\n`;
};
const fileRevision = async (file: string) => {
	const info = await stat(file);
	return { path: file, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, dev: info.dev, ino: info.ino };
};

test("parseSessionFile rejects >128KiB same-size middle edits and append-plus-middle edits", async () => {
	const root = await tmp();
	const file = join(root, "large.jsonl");
	await writeFile(file, largeSessionText(111));
	const first = await parseSessionFile(await fileRevision(file));
	assert.ok(first.parsed && first.cursor);
	assert.equal(parsedTotal(first.parsed), 511);
	const cursor = first.cursor;

	await writeFile(file, largeSessionText(222));
	const secondInfo = await fileRevision(file);
	assert.equal(secondInfo.size, (await fileRevision(file)).size);
	const second = await parseSessionFile(secondInfo, cursor);
	assert.ok(second.parsed);
	assert.equal(parsedTotal(second.parsed), 622);

	await writeFile(file, largeSessionText(222, true));
	const third = await parseSessionFile(await fileRevision(file), cursor);
	assert.ok(third.parsed);
	assert.equal(parsedTotal(third.parsed), 955);
});

test("createUsageStore rejects >128KiB same-size middle edits and append-plus-middle edits", async () => {
	const root = await tmp();
	const file = join(root, "large.jsonl");
	await writeFile(file, largeSessionText(111));
	const store = createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 });
	assert.equal((await store.get()).allTime.total, 511);
	await writeFile(file, largeSessionText(222));
	assert.equal((await store.get()).allTime.total, 622);
	await writeFile(file, largeSessionText(333, true));
	assert.equal((await store.get()).allTime.total, 1066);
});

test("shared usage cache preserves foreign records and prunes only current scan roots", async () => {
	const root = await tmp();
	const dirA = join(root, "a");
	const dirB = join(root, "b");
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	const cachePath = join(root, "cache.json");
	const time = new Date().toISOString();
	await writeFile(join(dirA, "a.jsonl"), sessionLine("a", time, 111));
	await writeFile(join(dirB, "b.jsonl"), sessionLine("b", time, 222));
	const basenames = (cache: unknown) => Object.keys((cache as { files: Record<string, unknown> }).files).map((path) => path.split("/").at(-1)).sort();

	const storeA = createUsageStore({ dirs: () => [dirA], cachePath, maxAgeMs: 0 });
	const storeB = createUsageStore({ dirs: () => [dirB], cachePath, maxAgeMs: 0 });
	assert.equal((await storeA.get()).allTime.total, 111);
	const onlyB = await storeB.get();
	assert.equal(onlyB.allTime.total, 222);
	assert.equal(onlyB.sessions, 1);
	assert.deepEqual(basenames(JSON.parse(await readFile(cachePath, "utf8"))), ["a.jsonl", "b.jsonl"]);

	const reloadedA = await createUsageStore({ dirs: () => [dirA], cachePath, maxAgeMs: 0 }).get();
	assert.equal(reloadedA.allTime.total, 111);
	assert.equal(reloadedA.sessions, 1);

	await rm(join(dirB, "b.jsonl"));
	const emptiedB = await createUsageStore({ dirs: () => [dirB], cachePath, maxAgeMs: 0 }).get();
	assert.equal(emptiedB.allTime.total, 0);
	assert.equal(emptiedB.sessions, 0);
	assert.deepEqual(basenames(JSON.parse(await readFile(cachePath, "utf8"))), ["a.jsonl"]);
	assert.equal((await createUsageStore({ dirs: () => [dirA], cachePath, maxAgeMs: 0 }).get()).allTime.total, 111);
});

test("shared usage cache does not resurrect pruned foreign records from stale memory", async () => {
	const root = await tmp();
	const dirA = join(root, "a");
	const dirB = join(root, "b");
	await mkdir(dirA, { recursive: true });
	await mkdir(dirB, { recursive: true });
	const cachePath = join(root, "cache.json");
	const time = new Date().toISOString();
	const aPath = join(dirA, "a.jsonl");
	const aText = sessionLine("a", time, 111);
	await writeFile(aPath, aText);
	await writeFile(join(dirB, "b.jsonl"), sessionLine("b", time, 222));
	const basenames = async () => Object.keys((JSON.parse(await readFile(cachePath, "utf8")) as { files: Record<string, unknown> }).files).map((path) => path.split("/").at(-1)).sort();

	const storeA = createUsageStore({ dirs: () => [dirA], cachePath, maxAgeMs: 0 });
	const storeB = createUsageStore({ dirs: () => [dirB], cachePath, maxAgeMs: 0 });
	assert.equal((await storeA.get()).allTime.total, 111);
	assert.equal((await storeB.get()).allTime.total, 222);
	assert.equal((await storeA.get()).allTime.total, 111);
	assert.deepEqual(await basenames(), ["a.jsonl", "b.jsonl"]);

	await rm(join(dirB, "b.jsonl"));
	assert.equal((await storeB.get()).allTime.total, 0);
	assert.deepEqual(await basenames(), ["a.jsonl"]);

	assert.equal((await storeA.get()).allTime.total, 111);
	assert.deepEqual(await basenames(), ["a.jsonl"]);
	await writeFile(aPath, aText);
	await utimes(aPath, 1_700_000_000, 1_700_000_000);
	assert.equal((await storeA.get()).allTime.total, 111);
	assert.deepEqual(await basenames(), ["a.jsonl"]);
});

const summarySession = (id: string, startedAt: number, endedAt: number): SessionSummary => ({
	id,
	project: "/p/x",
	label: "x",
	startedAt,
	endedAt,
	totals: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10, cost: 0.1, messages: 1 },
	models: {},
	tools: {},
	userMessages: 0,
	assistantMs: 0,
	longestRun: 0,
	peakContext: 0,
	compactions: 0,
	assistantOutput: true,
	stops: {},
	activeDays: 1,
});

test("aggregateLight mirrors full aggregate active-day fallback and zero-active-day skip", () => {
	const now = new Date();
	const nowMs = now.getTime();
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).getTime();
	const twoDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12).getTime();
	const future = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2, 12).getTime();
	const fallback: FileRecord = { size: 1, mtimeMs: nowMs, session: summarySession("fallback", twoDaysAgo, yesterday) };
	const todayTotals: UsageTotals = { input: 0, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10, cost: 0.1, messages: 1 };
	const active: FileRecord = {
		size: 1,
		mtimeMs: nowMs,
		events: [{ time: nowMs, model: "m", totals: todayTotals }],
		session: summarySession("today", nowMs, nowMs),
	};
	const futureRecord: FileRecord = {
		size: 1,
		mtimeMs: nowMs,
		events: [{ time: future, model: "m", totals: todayTotals }],
		session: summarySession("future", future, future),
	};
	const records = [fallback, active, futureRecord];
	const full = aggregate(records, 3, nowMs);
	const light = aggregateLight(records, 3, nowMs);
	assert.deepEqual(light.allTime, full.allTime);
	assert.deepEqual(light.month, full.month);
	assert.deepEqual(light.week, full.week);
	assert.deepEqual(light.today, full.today);
	assert.equal(light.streaks.activeDays, full.streaks.activeDays);
	assert.equal(light.streaks.current, full.streaks.current);
	assert.equal(light.streaks.longest, full.streaks.longest);
	assert.deepEqual(light.streaks.bestDay, full.streaks.bestDay);
	assert.equal(light.streaks.activeDays, 2);
	assert.equal(light.streaks.current, 2);
});

const prettyLine = (value: unknown): string => JSON.stringify(value, null, 2).replace(/\n\s*/g, " ");

test("parser prefilter accepts whitespace-formatted JSONL entries", async () => {
	const time = new Date(Date.now() - 60_000).toISOString();
	const entries = [
		{ type: "session", version: 3, id: "pretty", timestamp: time, cwd: "/x" },
		{ type: "message", id: "u1", timestamp: time, message: { role: "user", content: "hi" } },
		{
			type: "message",
			id: "a1",
			timestamp: time,
			message: {
				role: "assistant",
				provider: "p",
				model: "m",
				stopReason: "stop",
				usage: usage(),
				content: [{ type: "toolCall", name: "bash", arguments: {} }],
			},
		},
		{
			type: "message",
			id: "r1",
			timestamp: time,
			message: { role: "toolResult", toolName: "bash", isError: true, durationMs: 17, content: [] },
		},
		{ type: "compaction", id: "c1", timestamp: time },
		{ type: "branch_summary", id: "b1", timestamp: time },
	];
	const text = `${entries.map(prettyLine).join("\n")}\n`;
	const parsed = parseSessionBuffer(Buffer.from(text));
	assert.equal(parsed.userMessages, 1);
	const bash = parsed.tools.bash;
	assert.ok(bash);
	assert.equal(bash.calls, 1);
	assert.equal(bash.errors, 1);
	assert.equal(bash.durationMs, 17);
	assert.equal(parsed.stops.stop, 1);
	assert.equal(parsed.compactions, 2);
	assert.equal(parsedTotal(parsed), 180);

	const root = await tmp();
	await writeFile(join(root, "pretty.jsonl"), text);
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(stats.allTime.total, 180);
	assert.equal(stats.sessionReview?.recent[0]?.toolCalls, 1);
});
