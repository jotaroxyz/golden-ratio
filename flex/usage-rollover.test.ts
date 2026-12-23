import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { dateKey } from "../format.ts";
import { createUsageStore } from "./usage.ts";
import { parseSessionFile, type FileRecord, type ParsedSession } from "./usage-parser.ts";
import type { UsageTotals } from "../session.ts";

const tempDirs: string[] = [];
after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tmp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "usage-rollover-"));
	tempDirs.push(dir);
	return dir;
};

const entry = (value: object) => JSON.stringify(value);
const assistant = (id: string, timestamp: string, totalTokens: number) => entry({
	type: "message",
	id,
	timestamp,
	message: {
		role: "assistant",
		provider: "p",
		model: "m",
		usage: { input: 100, output: 50, cacheRead: 25, cacheWrite: 5, reasoning: 10, totalTokens, cost: { total: 0.01 } },
	},
});
const sessionHeader = (id: string, timestamp: string) => entry({ type: "session", version: 3, id, timestamp, cwd: "/x" });
const parsedTotal = (parsed: ParsedSession) =>
	Object.values(parsed.days).reduce((sum: number, bucket: UsageTotals) => sum + bucket.total, 0);
const cacheFiles = async (path: string) =>
	(JSON.parse(await readFile(path, "utf8")) as { files: Record<string, FileRecord> }).files;
const onlyRecord = (files: Record<string, FileRecord>): FileRecord => {
	const records = Object.values(files);
	assert.equal(records.length, 1);
	const record = records[0];
	assert.ok(record);
	return record;
};

test("usage store reparses cached records when the local day rolls over", async (t) => {
	const root = await tmp();
	const file = join(root, "session.jsonl");
	const cachePath = join(root, "cache.json");
	const day1 = new Date(2031, 2, 10, 12, 0, 0, 0);
	const day2 = new Date(2031, 2, 11, 12, 0, 0, 0);
	const tomorrowActivity = new Date(2031, 2, 11, 9, 30, 0, 0);
	const day1Key = dateKey(day1);
	const day2Key = dateKey(day2);
	await writeFile(file, [
		sessionHeader("rollover", day1.toISOString()),
		assistant("today", day1.toISOString(), 100),
		assistant("tomorrow", tomorrowActivity.toISOString(), 80),
	].join("\n") + "\n");

	t.mock.timers.enable({ apis: ["Date"], now: day1.getTime() });
	t.after(() => t.mock.timers.reset());
	const store = createUsageStore({ dirs: () => [root], cachePath, maxAgeMs: 0 });

	const first = await store.get();
	assert.equal(first.allTime.total, 100);
	assert.equal(first.today.total, 100);
	assert.equal(first.sessionsByPeriod?.today, 1);
	assert.equal(first.recentDays.at(-1)?.date, day1Key);
	assert.equal(first.recentDays.at(-1)?.total, 100);
	const firstRecord = onlyRecord(await cacheFiles(cachePath));
	assert.equal(firstRecord.localDay, day1Key);
	assert.equal(firstRecord.empty, undefined);
	assert.equal(firstRecord.events?.length, 1);

	const before = await stat(file);
	t.mock.timers.setTime(day2.getTime());
	const second = await store.get();
	const afterStat = await stat(file);
	assert.equal(afterStat.size, before.size);
	assert.equal(afterStat.mtimeMs, before.mtimeMs);

	assert.equal(second.allTime.total, 180);
	assert.equal(second.today.total, 80);
	assert.equal(second.sessionsByPeriod?.today, 1);
	assert.equal(second.recentDays.at(-1)?.date, day2Key);
	assert.equal(second.recentDays.at(-1)?.total, 80);
	assert.equal(second.recentDays.at(-2)?.date, day1Key);
	assert.equal(second.recentDays.at(-2)?.total, 100);

	const secondRecord = onlyRecord(await cacheFiles(cachePath));
	assert.equal(secondRecord.localDay, day2Key);
	assert.equal(secondRecord.events?.length, 2);
});

test("parseSessionFile reparses a reusable cursor when the local day rolls over", async (t) => {
	const root = await tmp();
	const file = join(root, "cursor.jsonl");
	const day1 = new Date(2031, 2, 10, 12, 0, 0, 0);
	const day2 = new Date(2031, 2, 11, 12, 0, 0, 0);
	const tomorrowActivity = new Date(2031, 2, 11, 9, 30, 0, 0);
	await writeFile(file, [
		sessionHeader("cursor", day1.toISOString()),
		assistant("today", day1.toISOString(), 100),
		assistant("tomorrow", tomorrowActivity.toISOString(), 80),
	].join("\n") + "\n");
	const info = await stat(file);
	const revision = {
		path: file,
		size: info.size,
		mtimeMs: info.mtimeMs,
		ctimeMs: info.ctimeMs,
		dev: info.dev,
		ino: info.ino,
	};

	t.mock.timers.enable({ apis: ["Date"], now: day1.getTime() });
	t.after(() => t.mock.timers.reset());
	const first = await parseSessionFile(revision);
	assert.ok(first.parsed);
	assert.ok(first.cursor);
	assert.equal(parsedTotal(first.parsed), 100);
	const cursor = first.cursor;

	t.mock.timers.setTime(day2.getTime());
	const second = await parseSessionFile(revision, cursor);
	assert.ok(second.parsed);
	assert.ok(second.cursor);
	assert.equal(parsedTotal(second.parsed), 180);
	assert.notEqual(second.cursor.state.maxTime, cursor.state.maxTime);
	assert.ok(second.parsed.days[dateKey(day2)]);
	const afterStat = await stat(file);
	assert.equal(afterStat.size, revision.size);
	assert.equal(afterStat.mtimeMs, revision.mtimeMs);
});
