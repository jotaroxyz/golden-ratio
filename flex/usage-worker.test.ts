import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { createUsageStore } from "./usage.ts";
import type { FileRecord, UsageParseResult } from "./usage-parser.ts";

const tempDirs: string[] = [];
after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tmp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "usage-worker-"));
	tempDirs.push(dir);
	return dir;
};

const TIMESTAMP = "2024-01-02T03:04:05.000Z";
const PADDING = 140 * 1024;

const usage = (totalTokens: number) => ({
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	reasoning: 0,
	totalTokens,
	cost: { total: 0 },
});

const sessionHeader = (id: string, parentSession?: string) => JSON.stringify({
	type: "session",
	version: 3,
	id,
	timestamp: TIMESTAMP,
	cwd: "/x",
	...(parentSession ? { parentSession } : {}),
});

const assistant = (id: string, totalTokens: number, padding = 0) => JSON.stringify({
	type: "message",
	id,
	timestamp: TIMESTAMP,
	message: {
		role: "assistant",
		provider: "p",
		model: "m",
		usage: usage(totalTokens),
		...(padding ? { content: [{ type: "text", text: "x".repeat(padding) }] } : {}),
	},
});

const recordTotal = (record: FileRecord | undefined): number => {
	assert.ok(record && !record.empty);
	return (record.events ?? []).reduce((sum, event) => sum + event.totals.total, 0);
};

const observeWorkerResponses = (t: TestContext, failFirst = false) => {
	const originalEmit = Worker.prototype.emit;
	const responses: UsageParseResult[][] = [];
	let failed = false;
	t.mock.method(Worker.prototype, "emit", function (this: Worker, event: string | symbol, ...args: unknown[]): boolean {
		if (event === "message") {
			const results = args[0] as UsageParseResult[];
			if (failFirst && !failed) {
				failed = true;
				return originalEmit.call(this, "error", new Error("injected usage worker failure"));
			}
			responses.push(results);
		}
		return originalEmit.call(this, event, ...args);
	});
	return { responses, failed: () => failed };
};

const writeEligibleFixture = async (root: string) => {
	await Promise.all(Array.from({ length: 32 }, (_, index) => {
		const path = join(root, `s${String(index).padStart(2, "0")}.jsonl`);
		return writeFile(path, [
			sessionHeader(`s${index}`),
			assistant(`m${index}`, index + 1, PADDING),
		].join("\n") + "\n");
	}));
};

test("small scans run locally", async (t) => {
	const root = await tmp();
	await writeFile(join(root, "small.jsonl"), [
		sessionHeader("small"),
		assistant("m", 7),
	].join("\n") + "\n");
	const { responses } = observeWorkerResponses(t);
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(stats.allTime.total, 7);
	assert.equal(responses.length, 0);
});

test("native workers roundtrip fork cursors and resume appended sessions across cache", { skip: availableParallelism() < 2 }, async (t) => {
	const root = await tmp();
	const parentRoot = await tmp();
	const parent = join(parentRoot, "parent.jsonl");
	const parentLine = assistant("shared", 100);
	await writeFile(parent, `${sessionHeader("parent")}\n${parentLine}\n`);
	const child = join(root, "child.jsonl");
	const childLines = [
		sessionHeader("child", parent),
		parentLine,
		assistant("unique-1", 150),
	];
	await writeFile(child, `${childLines.join("\n")}\n`);
	await writeFile(join(root, "simple.jsonl"), [
		sessionHeader("simple"),
		assistant("simple-1", 5, PADDING),
	].join("\n") + "\n");
	await Promise.all(Array.from({ length: 30 }, (_, index) => writeFile(
		join(root, `bulk-${index}.jsonl`),
		[
			sessionHeader(`bulk-${index}`),
			assistant(`bulk-m-${index}`, index + 1, PADDING),
		].join("\n") + "\n",
	)));

	const { responses } = observeWorkerResponses(t);
	const store = createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 });
	const stats = await store.get();
	assert.equal(stats.allTime.total, 620);
	assert.equal(stats.sessions, 32);

	const results = responses.flat();
	assert.ok(responses.length >= 2 && responses.length <= 4);
	assert.equal(results.length, 32);
	const forkResult = results.find((result) => result.record?.session?.id === "child");
	assert.ok(forkResult?.record && forkResult.cursor);
	assert.equal(recordTotal(forkResult.record), 150);
	const signatures = forkResult.cursor.state.forkOrigin?.signatures;
	assert.ok(signatures instanceof Set);
	assert.ok(signatures.has(parentLine));
	const simpleResult = results.find((result) => result.record?.session?.id === "simple");
	assert.ok(simpleResult?.record && simpleResult.cursor);
	assert.equal(recordTotal(simpleResult.record), 5);
	assert.equal(simpleResult.cursor.state.since, Number.NEGATIVE_INFINITY);

	await writeFile(child, `${[...childLines, assistant("unique-2", 25)].join("\n")}\n`);
	const updated = await store.get();
	assert.equal(updated.allTime.total, 645);
});

test("failed worker jobs retry locally without losing healthy batches", { skip: availableParallelism() < 2 }, async (t) => {
	const root = await tmp();
	await writeEligibleFixture(root);
	const { responses, failed } = observeWorkerResponses(t, true);
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(failed(), true);
	assert.ok(responses.length >= 1);
	assert.equal(stats.allTime.total, 528);
	assert.equal(stats.sessions, 32);
});
