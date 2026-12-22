import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { subagentSessionsDir } from "../paths.ts";
import { DEFAULT_CONFIG, DEFAULT_PRESENCE, sanitizeConfig, sanitizePresence } from "./config.ts";
import { compactTokens, dateKey, formatCost, renderTemplate } from "../format.ts";
import { buildPanelState } from "./panel-state.ts";
import { buildActivity, remainingFrames } from "./presence.ts";
import { createPresenceLock, listProcesses, publish, selectProcess, type ProcessInfo } from "./processes.ts";
import { gitBranch } from "./runtime.ts";
import { isRecord } from "../util.ts";
import { listSessionFiles, projectKey, sameSessionRevision } from "./sessions.ts";
import { transcriptTotals, usageTotal } from "../session.ts";
import { createUsageStore } from "./usage.ts";
import { parseSessionBuffer, parseSessionFile } from "./usage-parser.ts";
import { buildSessionReview, type SessionSummary } from "./session-stats.ts";
import { buildVariables, cacheHitRate, VARIABLE_INFO } from "./variables.ts";
import { startPanel } from "./web/server.ts";
import { buildHeatmapSlots, cents, compact, heatmapLevel, localDateKey, substituteTemplate } from "./web/client/format.js";

const tempDirs: string[] = [];
after(async () => {
	await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const tmp = async () => {
	const dir = await mkdtemp(join(tmpdir(), "flex-test-"));
	tempDirs.push(dir);
	return dir;
};

const parseSession = (text: string) => parseSessionBuffer(Buffer.from(text, "utf8"));
const entry = (value: object) => JSON.stringify(value);
const required = <T>(value: T | null | undefined): T => {
	assert.ok(value !== undefined && value !== null);
	return value;
};

const assistant = (timestamp: string, usage: object, model = "test-model", provider = "test-provider") =>
	entry({
		type: "message",
		id: "a1",
		parentId: null,
		timestamp,
		message: { role: "assistant", provider, model, usage },
	});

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

test("compactTokens keeps small numbers exact and abbreviates the rest", () => {
	assert.equal(compactTokens(0), "0");
	assert.equal(compactTokens(999), "999");
	assert.equal(compactTokens(1000), "1k");
	assert.equal(compactTokens(1234), "1.2k");
	assert.equal(compactTokens(1_240_000), "1.24M");
	assert.equal(compactTokens(2_000_000_000), "2B");
});

test("the ledger formats compact tokens without dropping significant digits", () => {
	assert.equal(compact(2_503_570_154), "2.5B");
	assert.equal(compact(2_000_000_000), "2B");
	assert.equal(compact(10_000), "10k");
	assert.equal(compact(1_240_000), "1.24M");
});

test("the ledger converts the total dollar amount to cents", () => {
	assert.equal(cents(47), "4,700¢");
	assert.equal(cents(1234.7), "123,470¢");
	assert.equal(cents(0.0042), "0.42¢");
	assert.equal(cents(0), "0¢");
});

test("formatCost avoids noise for zero and tiny values", () => {
	assert.equal(formatCost(0), "$0");
	assert.equal(formatCost(0.0042), "$0.0042");
	assert.equal(formatCost(1.5), "$1.50");
	assert.equal(formatCost(1234.7), "$1,235");
});

test("render resolves variables, ignores unknown ones, and honours fallbacks", () => {
	const vars = { model: "deepseek-v4.1-flash", dailyusage: "1,234" };
	assert.equal(renderTemplate("{{model}} · {{dailyusage}}", vars), "deepseek-v4.1-flash · 1,234");
	assert.equal(renderTemplate("{{ MODEL }}", vars), "deepseek-v4.1-flash");
	assert.equal(renderTemplate("x{{nope}}y", vars), "xy");
	assert.equal(renderTemplate("{{nope|fallback}}", vars), "fallback");
	assert.equal(renderTemplate("{{model|backup}}", vars), "deepseek-v4.1-flash");
});

test("buildActivity renders the default look and the asset fields, and caps long text", () => {
	const vars = { alltimeusage: "1,240,000", model: "deepseek-v4.1-flash" };
	const activity = buildActivity(DEFAULT_PRESENCE, vars, 1_700_000_000_000);
	assert.equal(activity.details, "All Time Usage: 1,240,000");
	assert.equal(activity.state, "Using model: deepseek-v4.1-flash");
	assert.deepEqual(activity.timestamps, { start: 1_700_000_000 });
	assert.equal(activity.type, 0);

	const long = buildActivity({ ...DEFAULT_PRESENCE, details: "x".repeat(300) }, vars, 0);
	assert.equal(long.details?.length, 128);

	assert.equal(buildActivity({ ...DEFAULT_PRESENCE, activityType: 2 }, vars, 0).type, 2);

	const empty = buildActivity({ ...DEFAULT_PRESENCE, details: "", state: "", showElapsed: false }, vars, 0);
	assert.equal(empty.details, undefined);
	assert.equal(empty.state, undefined);
	assert.equal(empty.timestamps, undefined);

	const assets = buildActivity(
		{ ...DEFAULT_PRESENCE, largeImage: "{{model}}", largeText: "  a   b  ", smallText: "x" },
		vars,
		0,
	).assets;
	assert.deepEqual(assets, { large_image: "deepseek-v4.1-flash", large_text: "a b", small_text: "x" });
});

test("activity buttons render variables, reject non-http urls, and stop at two", () => {
	const activity = buildActivity(
		{
			...DEFAULT_PRESENCE,
			buttons: [
				{ label: "{{model}}", url: "https://example.com/{{model}}" },
				{ label: "bad", url: "javascript:alert(1)" },
				{ label: "third", url: "https://example.com/3" },
			],
		},
		{ model: "m1" },
		0,
	);
	assert.deepEqual(activity.buttons, [
		{ label: "m1", url: "https://example.com/m1" },
		{ label: "third", url: "https://example.com/3" },
	]);
});

test("sanitizePresence clamps what a hand-edited file can express", () => {
	const clean = sanitizePresence({
		enabled: "yes",
		clientId: " 123456789012345678 ",
		details: "  a  ",
		updateIntervalSec: 2,
		buttons: [{ label: "ok", url: "https://x.dev" }, { label: "", url: "https://x.dev" }, { label: "l", url: "ftp://x" }],
		showElapsed: false,
	});
	assert.equal(clean.enabled, true);
	assert.equal(clean.clientId, "123456789012345678");
	assert.equal(clean.details, "a");
	assert.equal(clean.updateIntervalSec, 15);
	assert.equal(clean.showElapsed, false);
	assert.deepEqual(clean.buttons, [{ label: "ok", url: "https://x.dev" }]);
	assert.equal(sanitizePresence({}).enabled, DEFAULT_PRESENCE.enabled);
	assert.equal(sanitizePresence({ enabled: false }).enabled, false);
	assert.equal(sanitizePresence({ enabled: true }, { ...DEFAULT_PRESENCE, enabled: false }).enabled, true);
	assert.equal(sanitizePresence({ updateIntervalSec: 99_999 }).updateIntervalSec, 3600);
	assert.equal(sanitizePresence({ activityType: 3 }).activityType, 3);
	assert.equal(sanitizePresence({ activityType: 9 }).activityType, 0);
});

test("presence starts enabled and the window source defaults to latest", () => {
	assert.equal(DEFAULT_PRESENCE.enabled, true);
	assert.equal(DEFAULT_CONFIG.source, "latest");
	assert.equal(sanitizeConfig({ source: "longest" }).source, "longest");
	assert.equal(sanitizeConfig({ source: "nope" }).source, "latest");
	assert.equal(sanitizeConfig({}, { ...DEFAULT_CONFIG, source: "longest" }).source, "longest");
	assert.equal(sanitizeConfig({ presence: { enabled: true } }, { ...DEFAULT_CONFIG, source: "longest" }).source, "longest");
});

test("parseSession counts assistant, usage, and compaction entries by local day and model", () => {
	const first = "2026-01-05T10:00:00.000Z";
	const second = "2026-01-06T10:00:00.000Z";
	const text = [
		entry({ type: "session", version: 3, id: "s1", timestamp: first, cwd: "/x" }),
		assistant(first, usage()),
		entry({ type: "usage", id: "u1", parentId: "a1", timestamp: second, kind: "cache_warm", provider: "test-provider", model: "test-model", usage: usage({ input: 0, output: 0, cacheRead: 1000, totalTokens: 1000, cost: { total: 0.01 } }) }),
		entry({ type: "compaction", id: "c1", parentId: "u1", timestamp: second, summary: "s", firstKeptEntryId: "a1", usage: usage({ input: 0, output: 40, totalTokens: 40, cost: { total: 0.005 } }) }),
		entry({ type: "message", id: "m1", parentId: "c1", timestamp: second, message: { role: "user", content: "not usage" } }),
		"{not json but mentions \"usage\":{}",
	].join("\n");

	const { days, models } = parseSession(text);
	const dayOne = required(days[dateKey(new Date(first))]);
	const dayTwo = required(days[dateKey(new Date(second))]);
	assert.equal(dayOne.total, 180);
	assert.equal(dayOne.cost, 0.02);
	assert.equal(dayTwo.total, 1040);
	assert.ok(Math.abs(dayTwo.cost - 0.015) < 1e-9);
	// Compaction summaries carry usage but no model, so they land under "unknown".
	assert.equal(required(models["test-provider/test-model"]).total, 1180);
	assert.equal(required(models["test-provider/test-model"]).messages, 1);
	assert.equal(required(models.unknown).total, 40);
});

test("parseSession skips the copied history of a forked session", () => {
	const forkTime = "2026-01-10T00:00:00.000Z";
	const text = [
		entry({ type: "session", version: 3, id: "s2", timestamp: forkTime, cwd: "/x", parentSession: "/old.jsonl" }),
		assistant("2026-01-09T10:00:00.000Z", usage()),
		assistant("2026-01-10T01:00:00.000Z", usage({ totalTokens: 7, cost: { total: 0.001 } })),
	].join("\n");
	const { days } = parseSession(text);
	const totals = Object.values(days);
	assert.equal(totals.length, 1);
	assert.equal(required(totals[0]).total, 7);
});

test("toolResult usage is real spend: the ledger and the session agree on it", () => {
	const time = "2026-01-10T01:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id: "s3", timestamp: time, cwd: "/x" },
		{ type: "message", id: "a1", parentId: null, timestamp: time, message: { role: "assistant", provider: "test-provider", model: "test-model", usage: usage({ totalTokens: 100, cost: { total: 0.01 } }) } },
		{ type: "message", id: "tr1", parentId: "a1", timestamp: time, message: { role: "toolResult", toolName: "delegate", usage: usage({ totalTokens: 500, cost: { total: 0.05 } }) } },
	];
	const { days, models } = parseSession(entries.map((value) => entry(value)).join("\n"));
	const totals = Object.values(days);
	assert.equal(totals.length, 1);
	assert.equal(required(totals[0]).total, 600);
	assert.equal(required(totals[0]).messages, 1, "a tool result is spend, not a turn");
	assert.equal(transcriptTotals(entries).total, 600);
	assert.equal(transcriptTotals(entries).messages, 1);
	assert.equal(required(models.unknown).total, 500);
});

test("summary and non-turn usage contribute tokens but never turns", () => {
	const entries = [
		{ type: "message", timestamp: "2026-01-05T10:00:00.000Z", message: { role: "assistant", model: "m", usage: usage() } },
		{ type: "message", timestamp: "2026-01-05T10:00:00.000Z", message: { role: "user", content: "hi" } },
		{ type: "usage", timestamp: "2026-01-05T10:00:00.000Z", usage: usage({ totalTokens: 20, cost: { total: 0.001 } }) },
		{ type: "message", timestamp: "2026-01-05T10:00:00.000Z", message: { role: "toolResult", usage: usage({ totalTokens: 500, cost: { total: 0.05 } }) } },
	];
	const transcript = transcriptTotals(entries);
	assert.equal(transcript.total, 700);
	assert.equal(transcript.messages, 1);
	const ledger = required(parseSession(entries.map((value) => entry(value)).join("\n")).days[dateKey(new Date("2026-01-05T10:00:00.000Z"))]);
	assert.equal(ledger.total, 700);
	assert.equal(ledger.messages, 1);
	assert.ok(Math.abs(ledger.cost - 0.071) < 1e-9);
});

test("usage totals derive missing token totals without adding reasoning twice", () => {
	assert.equal(usageTotal({ input: 100, output: 50, cacheRead: 25, cacheWrite: 5, reasoning: 10 }), 180);
	assert.equal(usageTotal({ input: 100, output: 50, totalTokens: 0 }), 0);
});

test("subagent assistant and summary replays count live while child files supply the ledger", async () => {
	const { root, restore } = await isolateAgentDir("flex-test-");
	try {
		const time = "2026-01-10T01:00:00.000Z";
		const parentDir = join(root, "sessions");
		const childDir = join(subagentSessionsDir(), "parent-id", "nested");
		await mkdir(parentDir, { recursive: true });
		await mkdir(childDir, { recursive: true });
		const records = [
			{ type: "usage", timestamp: time, kind: "subagent", provider: "p", model: "child", usage: usage({ totalTokens: 500, cost: { total: 0.05 } }) },
			{ type: "usage", timestamp: time, kind: "subagent-summary", provider: "p", model: "child", usage: usage({ totalTokens: 40, cost: { total: 0.004 } }) },
			{ type: "usage", timestamp: time, kind: "subagent-tool", provider: "p", model: "child", usage: usage({ totalTokens: 20, cost: { total: 0.002 } }) },
			{ type: "usage", timestamp: time, kind: "future-kind", provider: "p", model: "parent", usage: usage({ totalTokens: 10, cost: { total: 0.001 } }) },
		];
		assert.equal(transcriptTotals(records).total, 10, "legacy subagent copies are owned by child files");
		assert.equal(transcriptTotals(records).messages, 0);
		const parent = [
			entry({ type: "session", timestamp: time, cwd: "/parent" }),
			assistant(time, usage({ totalTokens: 100, cost: { total: 0.01 } })),
			...records.map(entry),
		].join("\n");
		assert.equal(required(Object.values(parseSession(parent).days)[0]).total, 110);
		await writeFile(join(parentDir, "parent.jsonl"), parent);
		await writeFile(join(childDir, "child.jsonl"), [
			entry({ type: "session", timestamp: time, cwd: "/child", parentSession: join(parentDir, "parent.jsonl") }),
			assistant("2026-01-09T01:00:00.000Z", usage({ totalTokens: 999 })),
			assistant(time, required(records[0]).usage, "child", "p"),
			entry({ type: "compaction", timestamp: time, usage: required(records[1]).usage }),
			entry({ type: "message", timestamp: time, message: { role: "toolResult", usage: required(records[2]).usage } }),
		].join("\n"));
		await writeFile(join(childDir, "ignored.txt"), assistant(time, usage()));
		const dirs = [parentDir, subagentSessionsDir(), childDir, parentDir];
		const files = await listSessionFiles(dirs);
		assert.equal(files.length, 2);
		const firstFile = required(files[0]);
		assert.equal(sameSessionRevision(firstFile, { ...firstFile }), true);
		assert.equal(sameSessionRevision(firstFile, { ...firstFile, size: firstFile.size + 1 }), false);
		assert.equal(sameSessionRevision(firstFile, { ...firstFile, mtimeMs: firstFile.mtimeMs + 1 }), false);
		const stats = await createUsageStore({ dirs: () => dirs, cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
		assert.equal(stats.sessions, 2);
		assert.equal(stats.allTime.total, 670);
		assert.equal(stats.allTime.messages, 2);
		assert.ok(Math.abs(stats.allTime.cost - 0.067) < 1e-9);
		assert.equal(required(stats.models["p/child"]).total, 500);
	} finally {
		await restore();
	}
});

const processInfo = (pid: number, lastActivity: number, sessionTokens: number): ProcessInfo => ({
	pid,
	sessionId: `s${pid}`,
	sessionName: "",
	model: "m",
	provider: "p",
	project: "proj",
	cwd: "C:\\proj",
	branch: "main",
	thinking: "high",
	contextPercent: 10,
	sessionTokens,
	sessionCost: 0,
	lastActivity,
	startedAt: 0,
	updatedAt: Date.now(),
	presence: "off",
	presenceError: "",
});

test("selectProcess follows the last message or the heaviest session", () => {
	const a = processInfo(1, 100, 900);
	const b = processInfo(2, 200, 500);
	const c = processInfo(3, 50, 2000);
	assert.equal(selectProcess([a, b, c], "latest")?.pid, 2);
	assert.equal(selectProcess([a, b, c], "longest")?.pid, 3);
	assert.equal(selectProcess([a, b, c], "latest")?.sessionTokens, 500);
	assert.equal(selectProcess([], "latest"), undefined);
	const tied = [processInfo(4, 100, 10), processInfo(5, 100, 10)];
	assert.equal(selectProcess(tied, "latest")?.pid, 5);
	assert.equal(selectProcess(tied, "longest")?.pid, 5);
});

test("the process registry keeps live windows, drops dead pids, and never hides itself", async () => {
	const { root: dir, restore } = await isolateAgentDir("flex-test-");
	try {
		const self = processInfo(process.pid, 500, 42);
		publish(self);
		const live = listProcesses(Date.now());
		assert.equal(live.length, 1);
		const liveWindow = required(live[0]);
		assert.equal(liveWindow.sessionTokens, 42);
		assert.ok(liveWindow.updatedAt > 0);

		await writeFile(join(dir, "golden-ratio", "flex", "processes", `${process.pid}.json`), JSON.stringify({ ...self, contextPercent: "invalid" }));
		assert.deepEqual(listProcesses(), []);
		publish(self);
		publish(processInfo(999_999, 100, 10));
		const pruned = listProcesses(Date.now());
		assert.equal(pruned.some((entry) => entry.pid === 999_999), false);

		const injected = listProcesses(Date.now(), { ...self, updatedAt: Date.now(), sessionTokens: 77 });
		assert.equal(injected.find((entry) => entry.pid === process.pid)?.sessionTokens, 77);
	} finally {
		await restore();
	}
});

test("cache hit rate counts cache writes in the prompt denominator", () => {
	const allTime = { input: 100, output: 50, cacheRead: 300, cacheWrite: 100, reasoning: 0, total: 550, cost: 0, messages: 1 };
	const stats = { allTime, month: allTime, week: allTime, today: allTime, models: {}, recentDays: [], sessions: 1, updatedAt: 0 };
	assert.equal(cacheHitRate(stats), 0.6);
	const vars = buildVariables({
		stats,
		project: "app",
		cwd: "/app",
		session: allTime,
		startedAt: Date.now(),
	});
	assert.equal(vars.cachehitpercent, "60%");
});

test("buildVariables exposes every period and handles missing session context", () => {
	const totals = (total: number, cost: number, messages = 1) => ({
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 0,
		total,
		cost,
		messages,
	});
	const stats = {
		allTime: totals(1_240_000, 3.5, 10),
		month: totals(400_000, 1.5),
		week: totals(90_000, 0.4),
		today: totals(12_340, 0.02),
		models: {},
		recentDays: [],
		sessions: 42,
		updatedAt: 0,
	};
	const vars = buildVariables({
		stats,
		model: "deepseek-v4.1-flash",
		provider: "fasfas",
		project: "my-pi-setup",
		cwd: "D:\\2PROJECTS\\my-pi-setup",
		session: totals(555, 0.01),
		thinking: "high",
		gitBranch: "feat/flex",
		processes: 3,
		startedAt: Date.now(),
	});
	assert.equal(vars.alltimeusage, "1,240,000");
	assert.equal(vars.alltimeusage_short, "1.24M");
	assert.equal(vars.monthlyusage, "400,000");
	assert.equal(vars.weeklyusage, "90,000");
	assert.equal(vars.dailyusage, "12,340");
	assert.equal(vars.dailyusage_short, "12.3k");
	assert.equal(vars.alltimecost, "$3.50");
	assert.equal(vars.dailycost, "$0.02");
	assert.equal(vars.model, "deepseek-v4.1-flash");
	assert.equal(vars.provider, "fasfas");
	assert.equal(vars.project, "my-pi-setup");
	assert.equal(vars.sessionusage, "555");
	assert.equal(vars.contextpercent, "");
	assert.equal(vars.sessionname, "");
	assert.equal(vars.gitbranch, "feat/flex");
	assert.equal(vars.monthname, new Date().toLocaleDateString(undefined, { month: "long" }));
	assert.equal(vars.cachehitpercent, "0%");
	assert.equal(vars.processes, "3");
});

test("gitBranch reads HEAD, detached commits, and gitdir indirection", async () => {
	const root = await tmp();
	assert.equal(gitBranch(root), "");

	await mkdir(join(root, ".git"), { recursive: true });
	await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main");
	assert.equal(gitBranch(root), "main");

	await writeFile(join(root, ".git", "HEAD"), "0f1e2d3c4b5a69788796a5b4c3d2e1f0");
	assert.equal(gitBranch(root), "0f1e2d3");

	const worktree = join(root, "wt");
	await mkdir(worktree, { recursive: true });
	const realGit = join(root, "real-git");
	await mkdir(realGit, { recursive: true });
	await writeFile(join(realGit, "HEAD"), "ref: refs/heads/wt-branch");
	await writeFile(join(worktree, ".git"), `gitdir: ${realGit}`);
	assert.equal(gitBranch(worktree), "wt-branch");
});

test("usage store scans session files, reuses its cache, and picks up changes", async () => {
	const root = await tmp();
	const cachePath = join(root, "cache", "usage.json");
	const projectDir = join(root, "sessions", "--p--");
	await mkdir(projectDir, { recursive: true });
	const file = join(projectDir, "session.jsonl");
	await writeFile(
		file,
		[
			entry({ type: "session", version: 3, id: "s", timestamp: "2026-01-05T10:00:00.000Z", cwd: "/x" }),
			assistant("2026-01-05T10:00:00.000Z", usage()),
		].join("\n"),
	);

	const dirs = [join(root, "sessions")];
	const store = createUsageStore({ dirs: () => dirs, cachePath, maxAgeMs: 0 });
	const first = await store.get();
	assert.equal(first.allTime.total, 180);
	assert.equal(first.sessions, 1);
	assert.equal(first.recentDays.length, 30);
	assert.equal(first.yearDays?.length, 365);
	assert.equal(required(first.recentDays[29]).input, 0);
	assert.equal(required(first.recentDays[29]).cacheRead, 0);
	const cached: unknown = JSON.parse(await readFile(cachePath, "utf8"));
	assert.ok(isRecord(cached) && isRecord(cached.files));
	assert.equal(cached.version, 12);
	assert.equal(Object.keys(cached.files).length, 1);

	const again = await store.get();
	assert.equal(again.allTime.total, 180);
	const reloaded = await createUsageStore({ dirs: () => dirs, cachePath, maxAgeMs: 0 }).get();
	assert.equal(reloaded.sessionReview?.recent.length, 1);
	assert.equal(reloaded.sessionReview.recent[0]?.label, "x");

	await writeFile(
		file,
		[
			entry({ type: "session", version: 3, id: "s", timestamp: "2026-01-05T10:00:00.000Z", cwd: "/x" }),
			assistant("2026-01-05T10:00:00.000Z", usage()),
			assistant("2026-01-05T11:00:00.000Z", usage({ totalTokens: 20, cost: { total: 0.001 } })),
		].join("\n"),
	);
	const after = await store.get();
	assert.equal(after.allTime.total, 200);
	assert.equal(after.allTime.messages, 2);
});

test("summary and full reads share scans, promote details, and discard stale totals", async () => {
	const root = await tmp();
	const file = join(root, "session.jsonl");
	const time = new Date().toISOString();
	await writeFile(file, assistant(time, usage()));
	let scans = 0;
	const store = createUsageStore({
		dirs: () => { scans++; return [root]; },
		cachePath: join(root, "cache.json"),
		maxAgeMs: 0,
	});
	const [summary, full] = await Promise.all([store.getSummary(), store.get()]);
	assert.equal(scans, 1);
	assert.deepEqual(summary.allTime, full.allTime);
	assert.deepEqual(summary.models, {});
	assert.equal(summary.recentDays.length, 0);
	assert.equal(required(full.models["test-provider/test-model"]).total, 180);
	assert.equal(await store.getSummary(60_000), full);
	assert.equal((await store.getSummary()).models, full.models, "unchanged scans reuse detailed aggregates");

	await writeFile(file, [assistant(time, usage()), assistant(time, usage({ totalTokens: 20 }))].join("\n"));
	const changed = await store.getSummary();
	assert.equal(changed.allTime.total, 200);
	assert.deepEqual(changed.models, {});
	const promoted = await store.get(60_000);
	assert.equal(promoted.allTime.total, 200);
	assert.equal(required(promoted.models["test-provider/test-model"]).total, 200);
	assert.equal(await store.getSummary(60_000), promoted);

	await rm(file);
	assert.equal((await store.getSummary()).sessions, 0);
	assert.equal((await store.get(60_000)).allTime.total, 0);
	store.invalidate();
	assert.equal((await store.getSummary()).recentDays.length, 0);
});

test("usage store invalidate retires an in-flight scan and starts a fresh one", async () => {
	const root = await tmp();
	const staleDir = join(root, "stale");
	const freshDir = join(root, "fresh");
	await mkdir(staleDir, { recursive: true });
	await mkdir(freshDir, { recursive: true });
	const time = new Date().toISOString();
	const write = (dir: string, name: string, total: number) =>
		writeFile(join(dir, name), [
			entry({ type: "session", version: 3, id: name, timestamp: time, cwd: "/x" }),
			assistant(time, usage({ totalTokens: total, cost: { total: 0.01 } })),
		].join("\n"));
	await write(staleDir, "stale.jsonl", 111);
	await write(freshDir, "fresh.jsonl", 222);
	const cachePath = join(root, "cache", "usage.json");
	let scans = 0;
	const store = createUsageStore({
		dirs: () => {
			scans++;
			return [scans === 1 ? staleDir : freshDir];
		},
		cachePath,
		maxAgeMs: 0,
	});
	const stale = store.get();
	store.invalidate();
	const fresh = store.get();
	assert.equal(scans, 2, "a read after invalidate must not join the retired scan");
	assert.equal((await fresh).allTime.total, 222);
	await stale;
	assert.equal((await store.get(60_000)).allTime.total, 222);
	const cached: unknown = JSON.parse(await readFile(cachePath, "utf8"));
	assert.ok(isRecord(cached) && isRecord(cached.files));
	assert.deepEqual(Object.keys(cached.files).map((path) => path.split("/").at(-1)), ["fresh.jsonl"]);

	const loneCache = join(root, "lone-cache.json");
	const lone = createUsageStore({ dirs: () => [staleDir], cachePath: loneCache, maxAgeMs: 0 });
	const retired = lone.get();
	lone.invalidate();
	await retired;
	await assert.rejects(stat(loneCache), { code: "ENOENT" });
});

test("usage store counts subagent sessions from the agent dir", async () => {
	const { root: dir, restore } = await isolateAgentDir("flex-test-");
	try {
		const sessionDir = subagentSessionsDir();
		assert.equal(sessionDir, join(dir, "golden-ratio", "subagents"));
		await mkdir(sessionDir, { recursive: true });
		await writeFile(
			join(sessionDir, "x.jsonl"),
			[
				entry({ type: "session", version: 3, id: "s", timestamp: "2026-01-05T10:00:00.000Z", cwd: "/x" }),
				assistant("2026-01-05T10:00:00.000Z", usage()),
			].join("\n"),
		);
		const store = createUsageStore({ dirs: () => [subagentSessionsDir()], cachePath: join(dir, "usage-cache.json"), maxAgeMs: 0 });
		const stats = await store.get();
		assert.equal(stats.allTime.total, 180);
		assert.equal(stats.sessions, 1);
	} finally {
		await restore();
	}
});

test("a corrupt frame header stops parsing instead of looping forever", () => {
	const frame = (op: number, body: unknown) => {
		const payload = Buffer.from(JSON.stringify(body));
		const header = Buffer.alloc(8);
		header.writeInt32LE(op, 0);
		header.writeInt32LE(payload.length, 4);
		return Buffer.concat([header, payload]);
	};
	const good = frame(1, { cmd: "DISPATCH" });
	const parsed = remainingFrames(Buffer.concat([good, good]));
	assert.equal(parsed.frames.length, 2);
	assert.equal(parsed.rest.length, 0);
	const malformed = Buffer.concat([frame(1, null), frame(1, []), frame(1, "text"), good]);
	assert.deepEqual(remainingFrames(malformed).frames, remainingFrames(good).frames);

	const two = Buffer.concat([good, good]);
	two.writeInt32LE(-8, good.length + 4);
	const corrupt = remainingFrames(two);
	assert.equal(corrupt.frames.length, 1);
	assert.equal(corrupt.rest.length, 0);
});

test("the panel rejects unauthenticated requests, a wrong token, and an oversized body", async () => {
	const panel = await startPanel({ state: async () => ({ ok: true }), save: async () => ({ ok: true }), source: async () => ({ ok: true }), reconnect: () => {} });
	const parsed = new URL(panel.url);
	const origin = parsed.origin;
	const token = new URLSearchParams(parsed.hash.replace(/^#/, "")).get("token") ?? "";
	const route = (path: string) => `${origin}${path}`;
	const withAuth = (path: string, init: RequestInit = {}) => fetch(route(path), {
		...init,
		headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
	});
	try {
		assert.ok(token);
		assert.equal(parsed.searchParams.get("token"), null);
		assert.match(panel.url, /#token=/);
		assert.equal((await fetch(route("/api/state"))).status, 403);
		assert.equal((await fetch(route("/api/state"), { headers: { Authorization: "Bearer wrong" } })).status, 403);
		assert.equal((await fetch(route(`/api/state?token=${encodeURIComponent(token)}`))).status, 403, "tokens in URLs must not authenticate");
		const page = await fetch(route("/"));
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.doesNotMatch(html, /__PAGE_(?:STYLE|SCRIPT)__|__INLINE_(?:CSS|JS)__/);
		assert.doesNotMatch(html, /<style[\s>]/);
		const scriptSrc = /<script\s+type="module"\s+src="([^"]+)"\s*><\/script>/.exec(html)?.[1];
		assert.ok(scriptSrc);
		assert.ok(scriptSrc.startsWith("/assets/"));
		const pendingModules = [scriptSrc];
		const fetchedModules = new Set<string>();
		let moduleGraph = "";
		while (pendingModules.length) {
			const modulePath = pendingModules.pop() ?? "";
			if (fetchedModules.has(modulePath)) continue;
			fetchedModules.add(modulePath);
			const scriptResponse = await fetch(route(modulePath));
			assert.equal(scriptResponse.status, 200, modulePath);
			assert.match(scriptResponse.headers.get("content-type") ?? "", /javascript/, modulePath);
			const scriptText = await scriptResponse.text();
			moduleGraph += `\n${scriptText}`;
			for (const match of scriptText.matchAll(/(?:^|\n)\s*(?:import|export)\b[^\n]*?\bfrom\s+["'](\.\/[^"']+)["']/g)) {
				pendingModules.push(new URL(match[1] ?? "", `http://127.0.0.1${modulePath}`).pathname);
			}
		}
		assert.ok(fetchedModules.size > 1, "entry module graph must resolve more than the entry itself");
		assert.match(moduleGraph, /slide-ink/);
		const styleSrc = /<link\s+rel="stylesheet"\s+href="([^"]+)">/.exec(html)?.[1];
		assert.ok(styleSrc);
		assert.ok(styleSrc.startsWith("/assets/"));
		const styleResponse = await fetch(route(styleSrc));
		assert.equal(styleResponse.status, 200);
		assert.match(styleResponse.headers.get("content-type") ?? "", /text\/css/);
		assert.match(await styleResponse.text(), /\.slide-ink/);
		assert.match(html, /id="page-usage"/);
		assert.match(html, /id="page-sessions"/);
		assert.match(html, /id="page-presence"/);
		assert.match(html, /id="session-counts"/);
		assert.match(html, /id="nav-prev"/);
		assert.match(html, /id="nav-next"/);
		assert.match(html, /name="chartType"/);
		assert.doesNotMatch(html, /name="chartRange"/);
		assert.match(html, /value="bars"/);
		assert.match(html, /value="cumulative"/);
		assert.match(html, /value="heatmap"/);
		assert.match(html, /value="rhythm"/);
		assert.match(html, /id="hero-cents"/);
		assert.match(html, /name="breakdownView"/);
		assert.match(html, /id="export-card"/);
		assert.match(html, /id="card-canvas"/);
		assert.doesNotMatch(html, /value="stacked"/);
		assert.doesNotMatch(html, /value="trend"/);
		assert.doesNotMatch(html, /name="chartMetric"/);
		const indexPage = await fetch(route("/index.html"));
		assert.equal(indexPage.status, 200);
		assert.equal(await indexPage.text(), html);
		const state = await withAuth("/api/state");
		assert.equal(state.status, 200);
		assert.deepEqual(await state.json(), { ok: true });
		const big = await withAuth("/api/config", { method: "POST", body: "x".repeat(300 * 1024) });
		assert.equal(big.status, 413);
	} finally {
		panel.close();
	}
	assert.equal(panel.closed(), true);
});

test("usage store computes streaks, records, per-project totals, and rhythm", async () => {
	const root = await tmp();
	const cachePath = join(root, "cache", "usage.json");
	const projectDir = join(root, "sessions");
	await mkdir(projectDir, { recursive: true });

	const now = new Date();
	const isoAt = (daysAgo: number, hour: number) => {
		const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 15, 0);
		return d.toISOString();
	};

	await writeFile(
		join(projectDir, "a.jsonl"),
		[
			entry({ type: "session", version: 3, id: "a", timestamp: isoAt(2, 9), cwd: "D:\\work\\alpha-app" }),
			assistant(isoAt(2, 9), usage({ totalTokens: 100, cost: { total: 0.01 } })),
			assistant(isoAt(1, 14), usage({ totalTokens: 500, cost: { total: 0.05 } })),
		].join("\n"),
	);
	await writeFile(
		join(projectDir, "b.jsonl"),
		[
			entry({ type: "session", version: 3, id: "b", timestamp: isoAt(0, 14), cwd: "/home/dev/beta-api/" }),
			assistant(isoAt(0, 14), usage({ totalTokens: 250, cost: { total: 0.02 } })),
		].join("\n"),
	);

	const store = createUsageStore({ dirs: () => [projectDir], cachePath, maxAgeMs: 0 });
	const stats = await store.get();

	const streaks = required(stats.streaks);
	assert.equal(streaks.current, 3);
	assert.equal(streaks.longest, 3);
	assert.equal(streaks.activeDays, 3);
	assert.equal(streaks.bestDay?.total, 500);
	const biggest = required(streaks.biggestSession);
	assert.equal(biggest.project, "alpha-app");
	assert.equal(biggest.total, 600);

	const projects = required(stats.projects);
	const alpha = required(projects[projectKey("D:\\work\\alpha-app")]);
	const beta = required(projects[projectKey("/home/dev/beta-api/")]);
	assert.equal(alpha.total, 600);
	assert.equal(alpha.sessions, 1);
	assert.equal(beta.total, 250);
	assert.equal(beta.sessions, 1);
	assert.equal(beta.label, "beta-api");

	const rhythm = required(stats.rhythm);
	assert.equal(rhythm.hours[14], 750);
	assert.equal(rhythm.hours[9], 100);
	assert.equal(rhythm.weekdays.reduce((a, b) => a + b, 0), 850);
	const todayHours = required(stats.todayHours);
	assert.equal(todayHours.length, 24);
	assert.equal(todayHours[14]?.total, 250);
	const rhythmByPeriod = required(stats.rhythmByPeriod);
	assert.equal(rhythmByPeriod.today.hours[14], 250);
	assert.equal(rhythmByPeriod.week.hours[14], 750);
	const allDays = required(stats.allDays);
	assert.equal(allDays.length, 3);
	assert.equal(allDays[2]?.total, 250);
	const projectsByPeriod = required(stats.projectsByPeriod);
	assert.equal(projectsByPeriod.today[projectKey("/home/dev/beta-api/")]?.total, 250);
	assert.equal(projectsByPeriod.today[projectKey("D:\\work\\alpha-app")], undefined);
	assert.equal(stats.modelsByPeriod?.today["test-provider/test-model"]?.total, 250);
	const sessionsByPeriod = required(stats.sessionsByPeriod);
	assert.equal(sessionsByPeriod.today, 1);
	assert.equal(sessionsByPeriod.week, 2);

	const vars = buildVariables({
		stats,
		project: "beta-api",
		cwd: "/home/dev/beta-api",
		session: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0 },
		startedAt: Date.now(),
	});
	assert.equal(vars.streak, "3d");
	assert.equal(vars.longeststreak, "3d");
});

test("two folders sharing a basename stay separate rows with the same label", async () => {
	const root = await tmp();
	const cachePath = join(root, "cache", "usage.json");
	const dir = join(root, "sessions");
	await mkdir(dir, { recursive: true });
	const time = "2026-01-05T10:00:00.000Z";
	await writeFile(
		join(dir, "a.jsonl"),
		[entry({ type: "session", version: 3, id: "a", timestamp: time, cwd: "D:\\work\\alpha-app" }), assistant(time, usage({ totalTokens: 100 }))].join("\n"),
	);
	await writeFile(
		join(dir, "b.jsonl"),
		[entry({ type: "session", version: 3, id: "b", timestamp: time, cwd: "/home/dev/alpha-app/" }), assistant(time, usage({ totalTokens: 250 }))].join("\n"),
	);
	const stats = await createUsageStore({ dirs: () => [dir], cachePath, maxAgeMs: 0 }).get();
	assert.equal(Object.keys(stats.projects ?? {}).length, 2);
	assert.deepEqual(Object.values(stats.projects ?? {}).map((project) => project.label), ["alpha-app", "alpha-app"]);
	const rows = buildPanelState({
		config: DEFAULT_CONFIG,
		stats,
		processes: [],
		local: true,
		presenceState: "off",
		startOfSession: 0,
		configPath: "x",
		cachePath,
		sessionDirs: [dir],
	}).stats.projects;
	assert.deepEqual(rows.map((row) => row.project), ["alpha-app", "alpha-app"]);
});

test("parseSession ignores nested usage in content and long toolResults", () => {
	const time = "2026-01-10T01:00:00.000Z";
	const pad = "x".repeat(600);
	const text = [
		entry({ type: "session", version: 3, id: "s4", timestamp: time, cwd: "/x" }),
		entry({
			type: "message",
			id: "a1",
			parentId: null,
			timestamp: time,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: pad },
					{ type: "toolCall", name: "edit", arguments: { usage: { input: 9999, totalTokens: 9999, cost: { total: 9 } } } },
				],
				provider: "p1",
				model: "m1",
				usage: usage({ totalTokens: 120, cost: { total: 0.01 } }),
				stopReason: "toolUse",
			},
		}),
		entry({
			type: "message",
			id: "a2",
			parentId: "a1",
			timestamp: time,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: pad },
					{ type: "toolCall", name: "edit", arguments: { usage: { input: 8888, totalTokens: 8888, cost: { total: 8 } } } },
				],
				provider: "p1",
				model: "m1",
				stopReason: "aborted",
			},
		}),
		entry({
			type: "message",
			id: "tr1",
			parentId: "a2",
			timestamp: time,
			message: {
				role: "toolResult",
				content: [{ type: "text", text: `${pad} "usage":{"totalTokens":7777}` }],
				usage: usage({ totalTokens: 7777, cost: { total: 7 } }),
			},
		}),
	].join("\n");

	const { days, models } = parseSession(text);
	const totals = Object.values(days);
	assert.equal(totals.length, 1);
	assert.equal(required(totals[0]).total, 7897);
	assert.equal(required(totals[0]).messages, 1);
	assert.equal(required(models["p1/m1"]).total, 120);
	assert.equal(required(models["p1/m1"]).messages, 1);
});

test("parseSession records tool calls, errors, runs, context peaks, and compaction events", () => {
	const first = "2026-01-10T01:00:00.000Z";
	const second = "2026-01-10T01:05:00.000Z";
	const text = [
		entry({ type: "session", version: 3, id: "s-meta", timestamp: first, cwd: "/work/app" }),
		entry({ type: "message", id: "u1", timestamp: first, message: { role: "user", content: "hi" } }),
		entry({
			type: "message", id: "a1", timestamp: first,
			message: {
				role: "assistant", provider: "p", model: "m", stopReason: "toolUse", durationMs: 1000,
				usage: usage({ input: 10, cacheRead: 90, cacheWrite: 5, totalTokens: 125, cost: { total: 0.1 } }),
				content: [{ type: "toolCall", name: "edit", arguments: {} }],
			},
		}),
		entry({ type: "message", id: "r1", timestamp: first, message: { role: "toolResult", toolName: "edit", isError: true, durationMs: 40, content: [] } }),
		entry({
			type: "message", id: "a2", timestamp: first,
			message: {
				role: "assistant", provider: "p", model: "m", stopReason: "stop", durationMs: 2000,
				usage: usage({ input: 5, cacheRead: 1000, totalTokens: 1005, cost: { total: 0.05 } }),
				content: [{ type: "toolCall", name: "bash", arguments: {} }, { type: "text", text: "done" }],
			},
		}),
		entry({ type: "message", id: "r2", timestamp: first, message: { role: "toolResult", toolName: "bash", isError: false, durationMs: 60, content: [] } }),
		entry({ type: "message", id: "u2", timestamp: first, message: { role: "user", content: "again" } }),
		entry({ type: "compaction", id: "c1", timestamp: second, usage: usage({ totalTokens: 10, cost: { total: 0.01 } }) }),
		entry({ type: "message", id: "a3", timestamp: second, message: { role: "assistant", provider: "p", model: "m", stopReason: "aborted", durationMs: 500, content: [] } }),
	].join("\n");
	const parsed = parseSession(text);
	assert.equal(parsed.id, "s-meta");
	assert.equal(parsed.userMessages, 2);
	assert.equal(parsed.longestRun, 2);
	assert.equal(parsed.peakContext, 1010);
	assert.equal(parsed.compactions, 1);
	assert.equal(parsed.assistantOutput, true);
	assert.equal(parsed.assistantMs, 3500);
	assert.deepEqual(parsed.tools.edit, { calls: 1, errors: 1, durationMs: 40 });
	assert.deepEqual(parsed.tools.bash, { calls: 1, errors: 0, durationMs: 60 });
	assert.deepEqual(parsed.stops, { toolUse: 1, stop: 1, aborted: 1 });
	assert.equal(parsed.startedAt, Date.parse(first));
});

test("buildSessionReview aggregates scopes, records, and recent session rows", () => {
	const now = new Date(2026, 1, 15, 12, 0, 0);
	const at = (daysAgo: number, hour: number) => new Date(2026, 1, 15 - daysAgo, hour, 0, 0).getTime();
	const totals = (total: number, cost: number, messages: number) => ({
		input: 10, output: 20, cacheRead: 50, cacheWrite: 5, reasoning: 2, total, cost, messages,
	});
	const summary = (id: string, daysAgo: number, total: number, cost: number, messages: number, tools: SessionSummary["tools"], extra: Partial<SessionSummary> = {}): SessionSummary => ({
		id, project: `/p/${id}`, label: id, startedAt: at(daysAgo, 9), endedAt: at(daysAgo, 10),
		totals: totals(total, cost, messages),
		models: { "p/m": { total, cost, messages } },
		tools, userMessages: 2, assistantMs: 4000, longestRun: 3, peakContext: 50_000, compactions: 1,
		assistantOutput: true, stops: { stop: 2 }, activeDays: 1, ...extra,
	});
	const sessions = [
		summary("today", 0, 3000, 0.3, 6, { read: { calls: 3, errors: 1, durationMs: 100 }, edit: { calls: 1, errors: 0, durationMs: 50 } }, { longestRun: 5, peakContext: 70_000, compactions: 2 }),
		summary("yesterday", 1, 1000, 0.1, 2, { bash: { calls: 2, errors: 0, durationMs: 200 } }),
		summary("tendays", 10, 500, 0.05, 1, {}),
		summary("fortydays", 40, 200, 0.02, 1, {}),
	];
	const review = buildSessionReview(sessions, now);
	assert.equal(review.scopes.today.sessions, 1);
	assert.equal(review.scopes.week.sessions, 2);
	assert.equal(review.scopes.month.sessions, 3);
	assert.equal(review.scopes.allTime.sessions, 4);
	assert.equal(review.scopes.last7.sessions, 4);
	assert.equal(review.scopes.last30.sessions, 4);
	assert.equal(review.scopes.last90.sessions, 4);
	const all = review.scopes.allTime;
	assert.equal(all.totals.total, 4700);
	assert.equal(all.totals.messages, 10);
	assert.equal(all.toolCalls, 6);
	assert.equal(all.toolErrors, 1);
	assert.equal(all.toolDurationMs, 350);
	assert.equal(all.assistantMs, 16_000);
	assert.equal(all.longestRun, 5);
	assert.equal(all.peakContext, 70_000);
	assert.equal(all.compactions, 5);
	assert.deepEqual(all.tools.map((tool) => tool.tool), ["read", "bash", "edit"]);
	assert.equal(all.tools[0]?.calls, 3);
	assert.deepEqual(all.projects.map((project) => project.label), ["today", "yesterday", "tendays", "fortydays"]);
	assert.equal(all.models[0]?.sessions, 4);
	assert.equal(all.records.heaviest?.label, "today");
	assert.equal(all.records.longest?.label, "today");
	assert.equal(all.records.tooliest?.label, "today");
	assert.equal(all.records.turniest?.label, "today");
	assert.deepEqual(review.recent.map((row) => row.label), ["today", "yesterday", "tendays", "fortydays"]);
	assert.equal(review.recent[0]?.durationMs, 3_600_000);
	assert.equal(review.recent[0].tools[0]?.tool, "read");
	assert.equal(review.recent[0].models[0]?.model, "p/m");
});

test("buildSessionReview drops zero-usage failure shells but keeps zero-token text and tool sessions", () => {
	const now = new Date(2026, 1, 15, 12, 0, 0).getTime();
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 1 };
	const base = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
		id, project: "/p/x", label: id, startedAt: now - 1000, endedAt: now,
		totals, models: {}, tools: {}, userMessages: 1, assistantMs: 100, longestRun: 1,
		peakContext: 0, compactions: 0, assistantOutput: false, stops: { error: 1 }, activeDays: 1, ...extra,
	});
	const review = buildSessionReview([
		base("shell"),
		base("text", { assistantOutput: true }),
		base("tools", { tools: { bash: { calls: 1, errors: 0, durationMs: 10 } } }),
		base("spend", { totals: { ...totals, total: 50, cost: 0.01 } }),
	], new Date(now));
	assert.deepEqual(review.recent.map((row) => row.id).sort(), ["spend", "text", "tools"]);
	assert.equal(review.scopes.allTime.sessions, 3);
	assert.equal(review.scopes.allTime.totals.messages, 3);
});

test("usage store preserves zero-token text and tool sessions in the review", async () => {
	const root = await tmp();
	const dir = join(root, "sessions");
	await mkdir(dir, { recursive: true });
	const time = new Date().toISOString();
	const session = (id: string) => entry({ type: "session", version: 3, id, timestamp: time, cwd: "/x" });
	const user = entry({ type: "message", id: "u1", timestamp: time, message: { role: "user", content: "hi" } });
	await writeFile(
		join(dir, "text.jsonl"),
		[
			session("text"),
			user,
			entry({
				type: "message", id: "a1", timestamp: time,
				message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "hello" }] },
			}),
		].join("\n"),
	);
	await writeFile(
		join(dir, "tools.jsonl"),
		[
			session("tools"),
			user,
			entry({
				type: "message", id: "a1", timestamp: time,
				message: { role: "assistant", provider: "p", model: "m", content: [{ type: "toolCall", name: "bash", arguments: {} }] },
			}),
		].join("\n"),
	);
	await writeFile(
		join(dir, "shell.jsonl"),
		[
			session("shell"),
			user,
			entry({
				type: "message", id: "a1", timestamp: time,
				message: { role: "assistant", provider: "p", model: "m", stopReason: "error", content: [] },
			}),
		].join("\n"),
	);
	const stats = await createUsageStore({ dirs: () => [dir], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	const recent = stats.sessionReview?.recent ?? [];
	assert.deepEqual(recent.map((row) => row.id).sort(), ["text", "tools"]);
	const text = required(recent.find((row) => row.id === "text"));
	assert.equal(text.userMessages, 1);
	assert.equal(text.toolCalls, 0);
	const tool = required(recent.find((row) => row.id === "tools"));
	assert.equal(tool.toolCalls, 1);
	assert.equal(tool.tools[0]?.tool, "bash");
	assert.equal(stats.sessionReview?.scopes.allTime.sessions, 2);
});

test("buildSessionReview caps recent rows at 20 and session-count scopes at 7, 30, and 90", () => {
	const now = new Date(2026, 1, 15, 12, 0, 0);
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1, cost: 0, messages: 1 };
	const sessions: SessionSummary[] = Array.from({ length: 95 }, (_, index) => ({
		id: `s${index}`, project: "/p/x", label: "x",
		startedAt: now.getTime() - (index + 1) * 86_400_000,
		endedAt: now.getTime() - index * 86_400_000,
		totals, models: {}, tools: {}, userMessages: 1, assistantMs: 0, longestRun: 1,
		peakContext: 0, compactions: 0, assistantOutput: false, stops: {}, activeDays: 1,
	}));
	const review = buildSessionReview(sessions, now);
	assert.equal(review.recent.length, 20);
	assert.equal(review.scopes.last7.sessions, 7);
	assert.equal(review.scopes.last30.sessions, 30);
	assert.equal(review.scopes.last90.sessions, 90);
	assert.equal(review.scopes.allTime.sessions, 95);
	assert.equal(review.recent[0]?.id, "s0");
	assert.equal(review.recent[19]?.id, "s19");
});

test("usage store retains in-memory cache across foreign cache versions and restores the current version", async () => {
	const root = await tmp();
	const cachePath = join(root, "cache", "usage.json");
	const projectDir = join(root, "sessions");
	await mkdir(projectDir, { recursive: true });
	await writeFile(
		join(projectDir, "s.jsonl"),
		[
			entry({ type: "session", version: 3, id: "s", timestamp: "2026-01-05T10:00:00.000Z", cwd: "/x" }),
			assistant("2026-01-05T10:00:00.000Z", usage({ totalTokens: 300 })),
		].join("\n"),
	);

	const store = createUsageStore({ dirs: () => [projectDir], cachePath, maxAgeMs: 0 });
	assert.equal((await store.get()).allTime.total, 300);

	await writeFile(cachePath, JSON.stringify({ version: 1, files: {} }));
	assert.equal((await store.get()).allTime.total, 300);
	const restored: unknown = JSON.parse(await readFile(cachePath, "utf8"));
	assert.ok(isRecord(restored) && isRecord(restored.files));
	assert.equal(restored.version, 12);
	assert.equal(Object.keys(restored.files).length, 1);

	store.invalidate();
	const [file, record] = required(Object.entries(restored.files)[0]);
	assert.ok(isRecord(record));
	await writeFile(cachePath, JSON.stringify({ version: 12, files: { [file]: { ...record, events: "invalid" } } }));
	assert.equal((await store.get()).allTime.total, 300);
});

test("presence lock claims, respects live owners, takes over dead pids, and releases", async () => {
	const root = await tmp();
	const lockPath = join(root, "presence.pid");
	const pidPrefix = new RegExp(`^${process.pid}:`);
	const lock = createPresenceLock(() => lockPath, process.pid);
	assert.equal(lock.claim(), true);
	assert.match((await readFile(lockPath, "utf8")).trim(), pidPrefix);

	const sameProcessRival = createPresenceLock(() => lockPath, process.pid);
	assert.equal(sameProcessRival.claim(), false, "each acquisition owns its own token");
	const rival = createPresenceLock(() => lockPath, process.pid + 1);
	assert.equal(rival.claim(), false);

	lock.release();
	await writeFile(lockPath, "999999");
	assert.equal(lock.claim(), true);
	assert.match((await readFile(lockPath, "utf8")).trim(), pidPrefix);
	lock.release();
});

test("presence lock self-heals corrupt, empty, and dead-owner lock files", async () => {
	const lockPath = join(await tmp(), "presence.pid");
	for (const content of ["", "  \n", "not-a-pid", "999999", "0"]) {
		await writeFile(lockPath, content);
		const lock = createPresenceLock(() => lockPath, process.pid);
		assert.equal(lock.claim(), true, `claim should recover from ${JSON.stringify(content)}`);
		assert.match((await readFile(lockPath, "utf8")).trim(), new RegExp(`^${process.pid}:`));
		lock.release();
		await assert.rejects(stat(lockPath), { code: "ENOENT" });
	}
});

test("presence lock releases only when it still owns the file", async () => {
	const lockPath = join(await tmp(), "presence.pid");
	const lock = createPresenceLock(() => lockPath, process.pid);
	assert.equal(lock.claim(), true);
	await writeFile(lockPath, "999999");
	lock.release();
	assert.equal((await readFile(lockPath, "utf8")).trim(), "999999");
});

test("buildPanelState returns typed summary and VARIABLE_INFO documents every built variable", () => {
	const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0 };
	const stats = {
		allTime: { ...empty, total: 500, cost: 0.5, messages: 2 },
		month: empty,
		week: empty,
		today: empty,
		models: { "p/m1": { total: 500, cost: 0.5, messages: 2 } },
		projects: { app: { total: 500, cost: 0.5, messages: 2, sessions: 1, label: "app" } },
		recentDays: [],
		sessions: 1,
		updatedAt: 1000,
	};
	const dto = buildPanelState({
		config: DEFAULT_CONFIG,
		stats,
		processes: [],
		local: true,
		cwd: "/work/app",
		presenceState: "connected",
		startOfSession: 1000,
		configPath: "/tmp/goldenratio.json",
		cachePath: "/tmp/usage-cache.json",
		sessionDirs: [],
	});
	assert.equal(dto.presence.status, "connected");
	assert.equal(required(dto.stats.models[0]).model, "p/m1");
	assert.equal(required(dto.stats.projects[0]).project, "app");
	const documented = new Set(VARIABLE_INFO.map((item) => item.name));
	for (const key of Object.keys(dto.vars)) {
		assert.ok(documented.has(key), `VARIABLE_INFO missing ${key}`);
	}
});

test("flex client format helpers use local dates and preserve long image/button URLs", () => {
	assert.equal(localDateKey(new Date(2026, 2, 5)), "2026-03-05");
	assert.equal(heatmapLevel(0, 100), 0);
	assert.equal(heatmapLevel(100, 100), 4);
	const { slots, weeks } = buildHeatmapSlots([
		{ date: "2026-03-04", total: 10 },
		{ date: "2026-03-05", total: 20 },
	]);
	assert.equal(slots.length, weeks * 7);
	const longUrl = `https://example.com/${"a".repeat(180)}`;
	assert.equal(substituteTemplate(longUrl, {}, 256), longUrl);
	assert.equal(substituteTemplate(longUrl, {}, 128).length, 128);
});

test("parseSessionFile rejects larger rewrites and truncate-regrow instead of resuming stale state", async () => {
	const root = await tmp();
	const file = join(root, "s.jsonl");
	const time = new Date().toISOString();
	const session = (id: string, cwd: string) => entry({ type: "session", version: 3, id, timestamp: time, cwd });
	await writeFile(file, [session("old", "/old"), assistant(time, usage({ totalTokens: 100, cost: { total: 0.01 } }))].join("\n"));
	const store = createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 });
	assert.equal((await store.get()).allTime.total, 100);
	await writeFile(file, [
		session("new", "/new"),
		assistant(time, usage({ totalTokens: 5, cost: { total: 0.01 } })),
		entry({ type: "message", id: "extra", timestamp: time, message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "x".repeat(400) }] } }),
	].join("\n"));
	const rewritten = await store.get();
	assert.equal(rewritten.allTime.total, 5);
	assert.equal(rewritten.sessionReview?.recent[0]?.id, "new");
	assert.ok(rewritten.projects?.[projectKey("/new")]);
	await writeFile(file, "");
	assert.equal((await store.get()).allTime.total, 0);
	await writeFile(file, [session("again", "/again"), assistant(time, usage({ totalTokens: 55, cost: { total: 0.01 } }))].join("\n"));
	assert.equal((await store.get()).allTime.total, 55);

	// same size + restored mtime still changes file identity and must not be served from cache
	await writeFile(file, [session("s", "/x"), assistant(time, usage({ totalTokens: 100, cost: { total: 0.01 } }))].join("\n"));
	const fixed = 1_700_000_000;
	await utimes(file, fixed, fixed);
	const same = createUsageStore({ dirs: () => [root], cachePath: join(root, "cache2.json"), maxAgeMs: 0 });
	assert.equal((await same.get()).allTime.total, 100);
	await writeFile(file, [session("s", "/x"), assistant(time, usage({ totalTokens: 200, cost: { total: 0.01 } }))].join("\n"));
	await utimes(file, fixed, fixed);
	assert.equal((await same.get()).allTime.total, 200);
});

test("usage store refreshes snapshots after a foreign cache update", async () => {
	const root = await tmp();
	const file = join(root, "s.jsonl");
	const time = new Date().toISOString();
	const write = (total: number) => writeFile(file, [entry({ type: "session", version: 3, id: "s", timestamp: time, cwd: "/x" }), assistant(time, usage({ totalTokens: total, cost: { total: 0.01 } }))].join("\n"));
	await write(100);
	const cachePath = join(root, "cache.json");
	const a = createUsageStore({ dirs: () => [root], cachePath, maxAgeMs: 0 });
	const b = createUsageStore({ dirs: () => [root], cachePath, maxAgeMs: 0 });
	assert.equal((await a.get()).allTime.total, 100);
	await write(200);
	assert.equal((await b.get()).allTime.total, 200);
	assert.equal((await a.get()).allTime.total, 200);
	assert.equal((await a.get()).allTime.total, 200);
});

test("usage cache is timezone-neutral and deduplicates by file key", async () => {
	const originalTz = process.env.TZ;
	const root = await tmp();
	const file = join(root, "s.jsonl");
	const time = new Date(Date.now() - 60_000).toISOString();
	await writeFile(file, [entry({ type: "session", version: 3, id: "s", timestamp: time, cwd: "/x" }), assistant(time, usage())].join("\n"));
	try {
		process.env.TZ = "UTC";
		await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
		process.env.TZ = "America/Los_Angeles";
		const cached = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
		const fresh = await createUsageStore({ dirs: () => [root], cachePath: join(root, "fresh.json"), maxAgeMs: 0 }).get();
		assert.equal(cached.today.total, fresh.today.total);
		assert.deepEqual(cached.todayHours, fresh.todayHours);
		assert.deepEqual(cached.recentDays, fresh.recentDays);
		assert.deepEqual(cached.rhythm, fresh.rhythm);
		assert.equal(cached.sessionReview?.recent[0]?.key, fresh.sessionReview?.recent[0]?.key);
	} finally {
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	}
});

test("usage aggregation counts zero-token and cost-only sessions consistently", async () => {
	const root = await tmp();
	const time = new Date().toISOString();
	const session = (id: string) => entry({ type: "session", version: 3, id, timestamp: time, cwd: "/x" });
	await writeFile(join(root, "text.jsonl"), [session("text"), entry({ type: "message", id: "a1", timestamp: time, message: { role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "hi" }] } })].join("\n"));
	await writeFile(join(root, "tool.jsonl"), [session("tool"), entry({ type: "message", id: "a1", timestamp: time, message: { role: "assistant", provider: "p", model: "m", content: [{ type: "toolCall", name: "bash", arguments: {} }] } })].join("\n"));
	await writeFile(join(root, "cost.jsonl"), [session("cost"), assistant(time, usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { total: 0.5 } }))].join("\n"));
	await writeFile(join(root, "shell.jsonl"), [session("shell"), entry({ type: "message", id: "a1", timestamp: time, message: { role: "assistant", provider: "p", model: "m", stopReason: "error", content: [] } })].join("\n"));
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(stats.sessions, 3);
	assert.deepEqual(stats.sessionsByPeriod, { today: 3, week: 3, month: 3, allTime: 3 });
	assert.equal(required(stats.sessionReview).scopes.allTime.sessions, 3);
	assert.equal(required(stats.sessionReview).scopes.today.sessions, 3);
	assert.equal(Object.values(required(stats.projects)).reduce((sum, project) => sum + project.sessions, 0), 3);
	assert.equal(Object.values(required(stats.projects)).reduce((sum, project) => sum + project.cost, 0), 0.5);
	assert.equal(required(stats.streaks).activeDays, 1);
	assert.equal(required(stats.streaks).biggestSession?.cost, 0.5);
});

test("future-dated entries are excluded from every time scope", async () => {
	const root = await tmp();
	const future = new Date();
	future.setDate(future.getDate() + 1);
	future.setHours(12, 0, 0, 0);
	const timestamp = future.toISOString();
	await writeFile(join(root, "future.jsonl"), [entry({ type: "session", version: 3, id: "future", timestamp, cwd: "/x" }), assistant(timestamp, usage())].join("\n"));
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(stats.allTime.total, 0);
	assert.equal(stats.today.total, 0);
	assert.equal(required(stats.sessionsByPeriod).today, 0);
	assert.equal(required(stats.sessionReview).scopes.today.sessions, 0);
	assert.equal(required(stats.sessionReview).scopes.allTime.sessions, 0);
	assert.equal(required(stats.streaks).activeDays, 0);
	assert.equal(required(stats.streaks).current, 0);
	assert.equal(stats.recentDays.at(-1)?.date, dateKey(new Date()));
});

test("fork filtering uses parent provenance for copied history across clock skew", async () => {
	const root = await tmp();
	const parentPath = join(root, "parent.jsonl");
	const T = Date.parse(new Date().toISOString()) - 60_000;
	const old = new Date(T - 60_000).toISOString();
	const ahead = new Date(T + 60_000).toISOString();
	const back = new Date(T - 120_000).toISOString();
	const parentEntry = entry({ type: "message", id: "p1", timestamp: old, message: { role: "assistant", provider: "p", model: "m", usage: usage({ totalTokens: 100, cost: { total: 0.01 } }) } });
	const futureCopy = entry({ type: "message", id: "p2", timestamp: ahead, message: { role: "assistant", provider: "p", model: "m", usage: usage({ totalTokens: 50, cost: { total: 0.01 } }) } });
	await writeFile(parentPath, [entry({ type: "session", version: 3, id: "parent", timestamp: old, cwd: "/x" }), parentEntry, futureCopy].join("\n"));
	const childPath = join(root, "child.jsonl");
	const fresh = entry({ type: "message", id: "n1", timestamp: back, message: { role: "assistant", provider: "p", model: "m", usage: usage({ totalTokens: 7, cost: { total: 0.01 } }) } });
	await writeFile(childPath, [
		"not json",
		entry({ type: "session", version: 3, id: "child", timestamp: new Date(T).toISOString(), cwd: "", parentSession: "parent.jsonl" }),
		parentEntry,
		futureCopy,
		fresh,
	].join("\n"));
	const info = await stat(childPath);
	const parsed = await parseSessionFile({ path: childPath, size: info.size, mtimeMs: info.mtimeMs });
	const child = required(parsed.parsed);
	assert.equal(child.id, "child");
	assert.equal(child.project, "");
	assert.equal(Object.values(child.days).reduce((sum, bucket) => sum + bucket.total, 0), 7);
});

test("duplicate header ids keep distinct keys and symlink discovery follows logical names", async () => {
	const root = await tmp();
	const time = new Date().toISOString();
	for (const parent of ["one", "two"]) {
		const dir = join(root, "links", parent);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "a.jsonl"), [entry({ type: "session", version: 3, id: "a", timestamp: time, cwd: "/x" }), assistant(time, usage())].join("\n"));
	}
	const stats = await createUsageStore({ dirs: () => [join(root, "links")], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	const rows = stats.sessionReview?.recent ?? [];
	assert.equal(rows.length, 2);
	assert.deepEqual(rows.map((row) => row.id), ["a", "a"]);
	assert.equal(new Set(rows.map((row) => row.key)).size, 2);

	const dir = join(root, "sessions");
	const outside = join(root, "outside");
	await mkdir(dir, { recursive: true });
	await mkdir(outside, { recursive: true });
	await writeFile(join(outside, "target.data"), [entry({ type: "session", version: 3, id: "x", timestamp: time, cwd: "/x" }), assistant(time, usage())].join("\n"));
	await writeFile(join(outside, "real.jsonl"), [entry({ type: "session", version: 3, id: "y", timestamp: time, cwd: "/x" }), assistant(time, usage())].join("\n"));
	await symlink(join(outside, "target.data"), join(dir, "looks-like-session.jsonl"));
	await symlink(join(outside, "real.jsonl"), join(dir, "real-copy.jsonl"));
	await symlink(join(outside, "real.jsonl"), join(dir, "not-a-session.txt"));
	const files = await listSessionFiles([dir]);
	assert.equal(files.length, 2);
	assert.ok(files.every((file) => file.path === join(outside, "target.data") || file.path === join(outside, "real.jsonl")));
});

test("usage store retains month model/hour detail and handles both full/summary promise orders", async () => {
	const root = await tmp();
	const day = new Date();
	day.setDate(day.getDate() - 29);
	day.setHours(12, 0, 0, 0);
	const timestamp = day.toISOString();
	await writeFile(join(root, "s.jsonl"), [entry({ type: "session", version: 3, id: "s", timestamp, cwd: "/x" }), assistant(timestamp, usage())].join("\n"));
	const stats = await createUsageStore({ dirs: () => [root], cachePath: join(root, "cache.json"), maxAgeMs: 0 }).get();
	assert.equal(stats.month.total, 180);
	assert.equal(stats.modelsByPeriod?.month["test-provider/test-model"]?.total, 180);
	assert.equal(stats.rhythmByPeriod?.month.hours.reduce((sum, value) => sum + value, 0), 180);

	for (const reverse of [false, true]) {
		let scans = 0;
		const store = createUsageStore({ dirs: () => { scans++; return [root]; }, cachePath: join(root, `order-${reverse}.json`), maxAgeMs: 0 });
		if (reverse) await Promise.all([store.get(), store.getSummary()]);
		else await Promise.all([store.getSummary(), store.get()]);
		assert.equal(scans, 1);
		assert.equal((await store.get(60_000)).allTime.total, 180);
		assert.equal(scans, 1);
	}
});
