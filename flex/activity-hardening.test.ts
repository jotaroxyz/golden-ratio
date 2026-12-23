import assert from "node:assert/strict";
import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { subagentDir } from "../paths.ts";
import { emptyTotals, transcriptTotals } from "../session.ts";
import { isolated } from "../tests/isolate.ts";
import { FlexCoordinator } from "./activity-service.ts";

const required = <T>(value: T | null | undefined): T => {
	assert.ok(value !== undefined && value !== null);
	return value;
};

const usage = (total: number, cost = 0.01) => ({
	input: total, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: total,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

const messageEntry = (total: number, id = `a-${total}`) => ({
	type: "message", id, parentId: null, timestamp: new Date(Date.now() - 60_000).toISOString(),
	message: { role: "assistant", provider: "p", model: "m", usage: usage(total) },
});

type HarnessOptions = {
	sessionId?: string;
	getEntries: () => unknown[];
	getHeader?: () => unknown;
	managerExtra?: Record<string, unknown>;
};

function makeHarness(options: HarnessOptions) {
	const sessionId = options.sessionId ?? "fixture";
	const snapshot: any = {
		active: true, tracking: true, working: false, interactive: true,
		sessionId, sessionName: "fixture", sessionFile: undefined,
		sessionDir: "/fixture/sessions", cwd: "/fixture", mode: "rpc",
		model: { id: "m", provider: "p" }, modelId: "m", provider: "p", thinking: "high",
		startedAt: Date.now(), lastActivity: 0, elapsedMs: 0, turns: 0,
	};
	const ctx: any = {
		mode: "rpc", cwd: "/fixture",
		getContextUsage: () => ({ tokens: 1, percent: 0.1, contextWindow: 100 }),
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: options.getEntries,
			...(options.getHeader ? { getHeader: options.getHeader } : {}),
			getSessionName: () => "fixture",
			getSessionDir: () => "/fixture/sessions",
			...options.managerExtra,
		},
		ui: { notify: () => {} },
	};
	const listeners = new Map<string, Set<(event: any) => unknown>>();
	const facts: any = {
		on(type: string, listener: (event: any) => unknown) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
			return () => set.delete(listener);
		},
		snapshot: () => snapshot,
		context: () => snapshot.active ? ctx : undefined,
		identity: () => ({ key: "fixture-id", generation: 1 }),
		isCurrent: (id: any) => !!id && snapshot.active && id.key === "fixture-id" && id.generation === 1,
		setContext: () => {},
	};
	const errors: unknown[] = [];
	const coordinator = new FlexCoordinator({ facts, reportError: (error) => errors.push(error), clearError: () => {} });
	return { coordinator, internal: coordinator as any, errors, snapshot, ctx, sessionId };
}

test("live totals for a forked manager exclude copied parent history", { timeout: 10000 }, async () => {
	await isolated("activity-hardening-fork-", async (root) => {
		const parentDir = join(root, "parent");
		const forkDir = join(root, "fork");
		const timestamp = Date.now() - 120_000;
		const parent = SessionManager.create(parentDir, parentDir);
		parent.appendMessage({
			role: "assistant", content: [{ type: "text", text: "parent" }], timestamp, provider: "p", model: "m", api: "openai-completions",
			stopReason: "stop", usage: usage(100, 1),
		});
		const parentFile = required(parent.getSessionFile());
		const fork = SessionManager.forkFrom(parentFile, forkDir, forkDir);
		fork.appendMessage({
			role: "assistant", content: [{ type: "text", text: "child" }], timestamp, provider: "p", model: "m", api: "openai-completions",
			stopReason: "stop", usage: usage(50, 0.5),
		});
		assert.equal(transcriptTotals(fork.getEntries()).total, 150, "entry lists alone carry no fork header");
		assert.equal(transcriptTotals(fork.getEntries(), fork.getHeader()).total, 50, "header-aware totals keep only child usage");

		const { coordinator, internal, errors, ctx, sessionId } = makeHarness({
			sessionId: fork.getSessionId(),
			getEntries: () => fork.getEntries(),
			getHeader: () => fork.getHeader(),
			managerExtra: {
				getEntryCount: () => fork.getEntryCount(),
				getLeafEntry: () => fork.getLeafEntry(),
				getLeafId: () => fork.getLeafId(),
				getSessionDir: () => fork.getSessionDir(),
			},
		});
		try {
			internal.sessionChildren.set(sessionId, { totals: emptyTotals(), refreshedAt: Date.now() });
			const totals = internal.sessionTotals(ctx);
			assert.equal(totals.total, 50);
			assert.equal(totals.cost, 0.5);
			assert.equal(totals.messages, 1);
			internal.publishSelfProcess();
			assert.equal(internal.self.sessionTokens, 50);
			assert.equal(internal.self.sessionCost, 0.5);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("child cache rescans same-size rewrites with a restored mtime", { timeout: 10000 }, async () => {
	await isolated("activity-hardening-child-", async () => {
		const sessionId = "parent-session";
		const dir = subagentDir(sessionId);
		await mkdir(dir, { recursive: true });
		const file = join(dir, "child.jsonl");
		const timestamp = new Date(Date.now() - 120_000).toISOString();
		const content = (total: number) => [
			JSON.stringify({ type: "session", version: 3, id: "child", timestamp, cwd: "/child" }),
			JSON.stringify(messageEntry(total, "child-message")),
		].join("\n");
		assert.equal(Buffer.byteLength(content(100)), Buffer.byteLength(content(200)));
		await writeFile(file, content(100));
		const fixed = Math.floor((Date.now() - 60_000) / 1000) * 1000;
		await utimes(file, fixed, fixed);
		const first = await stat(file);

		const { coordinator, internal, errors } = makeHarness({ sessionId, getEntries: () => [] });
		try {
			assert.equal((await internal.scanChildTotals(sessionId)).total, 100);
			const key = required([...internal.childSessions.keys()][0]);
			const cached = required(internal.childSessions.get(key));
			assert.equal(typeof cached.ctimeMs, "number");
			assert.equal(typeof cached.dev, "number");
			assert.equal(typeof cached.ino, "number");

			await new Promise((resolve) => setTimeout(resolve, 20));
			await writeFile(file, content(200));
			await utimes(file, fixed, fixed);
			const second = await stat(file);
			assert.equal(second.size, first.size);
			assert.equal(second.mtimeMs, first.mtimeMs);

			assert.equal((await internal.scanChildTotals(sessionId)).total, 200);
			assert.equal(required(internal.childSessions.get(key)).totals.total, 200);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("transcript totals cache reuses a manager revision and invalidates on entry changes", { timeout: 10000 }, async () => {
	await isolated("activity-hardening-cache-", async () => {
		const entries: unknown[] = [messageEntry(100)];
		let getEntriesCalls = 0;
		const { coordinator, internal, errors, ctx, sessionId } = makeHarness({
			getEntries: () => {
				getEntriesCalls++;
				return entries;
			},
			managerExtra: {
				getEntryCount: () => entries.length,
				getLeafEntry: () => entries.at(-1),
				getLeafId: () => (entries.at(-1) as { id?: string } | undefined)?.id ?? null,
			},
		});
		try {
			internal.sessionChildren.set(sessionId, { totals: emptyTotals(), refreshedAt: Date.now() });
			assert.equal(internal.sessionTotals(ctx).total, 100);
			assert.equal(getEntriesCalls, 1);
			assert.equal(internal.sessionTotals(ctx).total, 100);
			assert.equal(getEntriesCalls, 1, "unchanged manager revision must not copy or rescan entries");

			entries.push(messageEntry(50));
			assert.equal(internal.sessionTotals(ctx).total, 150);
			assert.equal(getEntriesCalls, 2);
			entries[1] = messageEntry(75);
			assert.equal(internal.sessionTotals(ctx).total, 175);
			assert.equal(getEntriesCalls, 3, "same-length leaf replacement invalidates the cache");
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("hot activity paths scan once, throttle before computing, and refresh on new entries", { timeout: 10000 }, async () => {
	await isolated("activity-hardening-hot-", async () => {
		let entryReads = 0;
		const countedEntry = (total: number, id: string) => {
			const message = { role: "assistant", provider: "p", model: "m", usage: usage(total) };
			return {
				type: "message", id, parentId: null, timestamp: new Date(Date.now() - 60_000).toISOString(),
				get message() {
					entryReads++;
					return message;
				},
			};
		};
		const entries: unknown[] = [countedEntry(100, "a-1")];
		const { coordinator, internal, errors, sessionId } = makeHarness({
			getEntries: () => entries,
		});
		internal.sessionChildren.set(sessionId, { totals: emptyTotals(), refreshedAt: Date.now() });
		internal.configValue = {
			...internal.configValue,
			presence: {
				...internal.configValue.presence,
				enabled: true,
				clientId: "123456789012345678",
				details: "{{sessionusage}}",
				state: "Usage",
				showElapsed: false,
			},
		};
		let pushed = 0;
		internal.presence.start = () => {};
		internal.presence.setActivity = () => { pushed++; };
		internal.lock.claim = () => true;
		internal.activeProcesses = () => internal.self ? [internal.self] : [];
		internal.store.getSummary = async () => ({
			allTime: emptyTotals(), today: emptyTotals(), week: emptyTotals(), month: emptyTotals(), sessions: 0,
		});
		let totalsCalls = 0;
		const originalTotals = internal.sessionTotals.bind(internal);
		internal.sessionTotals = (context: unknown, source?: unknown) => {
			totalsCalls++;
			return originalTotals(context, source);
		};
		try {
			await internal.refreshRunState();
			assert.equal(pushed, 1, "presence push ran");
			assert.equal(totalsCalls, 1, "refreshRunState computes live totals once and passes them through");
			const readsAfterRefresh = entryReads;
			assert.ok(readsAfterRefresh > 0);
			assert.equal(internal.self.sessionTokens, 100);

			internal.publishSelfProcess();
			assert.equal(totalsCalls, 1, "10s throttle skips computation before sessionTotals");
			assert.equal(entryReads, readsAfterRefresh, "throttled publish does not scan the transcript");

			entries.push(countedEntry(50, "a-2"));
			internal.publishSelfProcess();
			assert.equal(totalsCalls, 2, "new entries invalidate the cache inside the throttle window");
			assert.ok(entryReads > readsAfterRefresh);
			assert.equal(internal.self.sessionTokens, 150);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("overlapping refresh keeps newer totals and matching published source", { timeout: 10000 }, async () => {
	await isolated("activity-hardening-stale-", async () => {
		const entries: unknown[] = [messageEntry(100)];
		const { coordinator, internal, errors, sessionId } = makeHarness({ getEntries: () => entries });
		internal.sessionChildren.set(sessionId, { totals: emptyTotals(), refreshedAt: Date.now() });
		internal.configValue = {
			...internal.configValue,
			presence: {
				...internal.configValue.presence,
				enabled: true,
				clientId: "123456789012345678",
				details: "{{sessionusage}}",
				state: "Usage",
				showElapsed: false,
			},
			widget: { enabled: true, port: 8787, key: "test-key" },
		};
		internal.presence.start = () => {};
		internal.presence.setActivity = () => {};
		internal.lock.claim = () => true;
		internal.activeProcesses = () => internal.self ? [internal.self] : [];
		internal.store.getSummary = async () => ({
			allTime: emptyTotals(), today: emptyTotals(), week: emptyTotals(), month: emptyTotals(),
			sessions: 0, updatedAt: Date.now(),
		});
		const snapshots: Array<Record<string, any>> = [];
		internal.widgetServer = {
			closed: () => false,
			close: () => {},
			port: 8787,
			key: "test-key",
			setSnapshot: (payload: Record<string, any>) => { snapshots.push(payload); },
		};
		internal.scheduleUpdate = () => {};
		const originalVariableContext = internal.variableContext.bind(internal);
		let releaseFirst!: () => void;
		let firstStarted!: () => void;
		const started = new Promise<void>((resolve) => { firstStarted = resolve; });
		const release = new Promise<void>((resolve) => { releaseFirst = resolve; });
		let variableCalls = 0;
		internal.variableContext = async (...args: any[]) => {
			variableCalls++;
			if (variableCalls === 1) {
				firstStarted();
				await release;
			}
			return originalVariableContext(...args);
		};
		try {
			const first = internal.refreshRunState();
			await started;
			assert.equal(internal.self?.sessionTokens, 100);
			entries.push(messageEntry(150, "a-150"));
			await internal.refreshRunState();
			assert.equal(internal.self?.sessionTokens, 250);
			releaseFirst();
			await first;
			assert.equal(internal.self?.sessionTokens, 250, "stale refresh must not overwrite self totals");
			assert.equal(internal.self?.sessionCost, 0.02);
			assert.match(String(internal.publishedSelf?.signature), /"sessionTokens":250/);
			assert.equal(internal.publishedSelf?.transcriptSource?.mode, "entries");
			assert.equal(internal.publishedSelf?.transcriptSource?.entries.length, 2, "published source must match newer totals");
			assert.equal(internal.transcriptCache?.source.entries.length, 2, "cache source keeps the newer revision");
			internal.publishSelfProcess();
			assert.equal(internal.self?.sessionTokens, 250, "10s shortcut must not reuse stale totals");
			assert.equal(snapshots.at(-1)?.sessionTotals?.total, 250, "widget snapshot uses newer totals");
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});
