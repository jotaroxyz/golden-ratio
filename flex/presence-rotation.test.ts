import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compactTokens, formatCost, formatDuration, fullTokens } from "../format.ts";
import { emptyTotals, type UsageTotals } from "../session.ts";
import { isolated } from "../tests/isolate.ts";
import { required } from "../tests/support.ts";
import { FlexCoordinator } from "./activity-service.ts";
import { DEFAULT_CONFIG, saveConfig } from "./config.ts";
import { presenceLockPath, type ProcessInfo } from "./processes.ts";
import type { UsageStats } from "./usage-aggregate.ts";

const BASE = 1_700_000_000_000;
const INTERVAL_MS = 5000;

const stats = (allTime: UsageTotals): UsageStats => ({
	allTime, today: emptyTotals(), week: emptyTotals(), month: emptyTotals(),
	models: {}, recentDays: [], sessions: 0, updatedAt: BASE,
});

const usage = (input: number, cacheRead: number, cacheWrite: number, total: number, cost: number) => ({
	input, output: 0, cacheRead, cacheWrite, reasoning: 0, totalTokens: total,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

const cachePercent = (input: number, cacheRead: number, cacheWrite: number): string => {
	const prompt = input + cacheRead + cacheWrite;
	return `${Math.round(prompt > 0 ? (cacheRead / prompt) * 100 : 0)}%`;
};

function makeHarness(sessionId = "local-session") {
	const entries: any[] = [{
		type: "message", id: "local-entry", parentId: null, timestamp: new Date(BASE - 60_000).toISOString(),
		message: {
			role: "assistant", provider: "local-provider", model: "local-model",
			usage: usage(100, 300, 100, 500, 0.5),
		},
	}];
	const contextUsage = { tokens: 1234, percent: 12.34, contextWindow: 200_000 };
	const snapshot: any = {
		active: true, tracking: true, working: false, interactive: true,
		sessionId, sessionName: "local-name", sessionFile: undefined,
		sessionDir: "/fixture/sessions", cwd: "/fixture", mode: "rpc",
		model: { id: "local-model", provider: "local-provider" }, modelId: "local-model",
		provider: "local-provider", thinking: "high",
		startedAt: BASE - 65_000, lastActivity: 1, elapsedMs: 0, turns: 0,
	};
	const ctx: any = {
		mode: "rpc", cwd: "/fixture",
		getContextUsage: () => contextUsage,
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: () => entries,
			getSessionName: () => "local-name",
			getSessionDir: () => "/fixture/sessions",
		},
		ui: { notify: () => {} },
	};
	const listeners = new Map<string, Set<(event: any) => unknown>>();
	const errors: unknown[] = [];
	const facts: any = {
		on(type: string, listener: (event: any) => unknown) {
			const set = listeners.get(type) ?? new Set();
			set.add(listener);
			listeners.set(type, set);
			return () => set.delete(listener);
		},
		snapshot: () => snapshot,
		context: () => ctx,
		identity: () => ({ key: `${sessionId}-identity`, generation: 1 }),
		isCurrent: (id: any) => !!id && id.key === `${sessionId}-identity` && id.generation === 1,
		setContext: () => {},
	};
	const coordinator = new FlexCoordinator({ facts, reportError: (error) => errors.push(error), clearError: () => {} });
	return { coordinator, internal: coordinator as any, errors, snapshot, ctx, entries, contextUsage, sessionId };
}

const processInfo = (pid: number, sessionId: string, overrides: Partial<ProcessInfo> = {}): ProcessInfo => ({
	pid,
	sessionId,
	sessionName: `${sessionId}-name`,
	model: `${sessionId}-model`,
	provider: `${sessionId}-provider`,
	project: `${sessionId}-project`,
	cwd: `/${sessionId}`,
	branch: `${sessionId}-branch`,
	thinking: "high",
	contextPercent: 0,
	contextTokens: 0,
	contextWindow: 1000,
	sessionTokens: 0,
	sessionCost: 0,
	sessionCache: { input: 0, cacheRead: 0, cacheWrite: 0 },
	lastActivity: 1,
	startedAt: BASE,
	updatedAt: BASE,
	presence: "off",
	presenceError: "",
	...overrides,
});

function connectPresence(internal: any, config = DEFAULT_CONFIG) {
	const value = structuredClone(config);
	value.presence = {
		...value.presence,
		enabled: true,
		clientId: "123456789012345678",
		showElapsed: false,
	};
	internal.configValue = value;
	const activities: Array<{ details?: string; state?: string }> = [];
	internal.presence.start = () => {};
	internal.presence.setActivity = (activity: { details?: string; state?: string }) => { activities.push(activity); };
	internal.scheduleUpdate = () => {};
	internal.scanChildTotals = async () => emptyTotals();
	internal.store.getSummary = async () => stats({
		...emptyTotals(), input: 1000, cacheRead: 0, cacheWrite: 0, total: 1000,
	});
	internal.store.get = async () => stats({
		...emptyTotals(), input: 1000, cacheRead: 0, cacheWrite: 0, total: 1000,
	});
	return { activities, config: value };
}

test("one stable owner rotates live sessions round-robin with coherent local and remote variables", { timeout: 15000 }, async (t) => {
	await isolated("flex-presence-rotation-", async () => {
		t.mock.timers.enable({ apis: ["Date"], now: BASE });
		t.after(() => t.mock.timers.reset());
		const { coordinator, internal, errors, snapshot } = makeHarness();
		const { activities } = connectPresence(internal);
		internal.configValue.presence.details = "{{session}}|{{model}}|{{sessionusage}}|{{sessioncost}}|{{cachehitpercent}}";
		internal.configValue.presence.state = "{{contexttokens}}|{{contextwindow}}|{{contextpercent}}|{{elapsed}}";
		const remoteA = processInfo(4242, "remote-a", {
			lastActivity: BASE + 1_000_000,
			sessionTokens: 100,
			sessionCost: 0.1,
			sessionCache: { input: 50, cacheRead: 50, cacheWrite: 0 },
			contextPercent: 40,
			contextTokens: 4000,
			contextWindow: 10_000,
			startedAt: BASE - 125_000,
		});
		const remoteB = processInfo(4243, "remote-b", {
			lastActivity: BASE + 500_000,
			sessionTokens: 9_999_999,
			sessionCost: 9.99,
			sessionCache: { input: 200, cacheRead: 100, cacheWrite: 700 },
			contextPercent: 75,
			contextTokens: 6000,
			contextWindow: 8000,
			startedAt: BASE - 3_665_000,
		});
		try {
			internal.sessionChildren.set("local-session", { totals: emptyTotals(), refreshedAt: Date.now() });
			internal.publishSelfProcess();
			const local = required(internal.self);
			const processes = [remoteB, local, remoteA];
			const expected = new Map<string, { details: () => string; state: (now: number) => string }>([
				["local-session", {
					details: () => `local-session|local-model|${fullTokens(500)}|${formatCost(0.5)}|${cachePercent(100, 300, 100)}`,
					state: (now) => `${fullTokens(1234)}|${compactTokens(200_000)}|12%|${formatDuration(now - snapshot.startedAt)}`,
				}],
				["remote-a", {
					details: () => `remote-a|remote-a-model|${fullTokens(100)}|${formatCost(0.1)}|${cachePercent(50, 50, 0)}`,
					state: (now) => `${fullTokens(4000)}|${compactTokens(10_000)}|40%|${formatDuration(now - remoteA.startedAt)}`,
				}],
				["remote-b", {
					details: () => `remote-b|remote-b-model|${fullTokens(9_999_999)}|${formatCost(9.99)}|${cachePercent(200, 100, 700)}`,
					state: (now) => `${fullTokens(6000)}|${compactTokens(8000)}|75%|${formatDuration(now - remoteB.startedAt)}`,
				}],
			]);
			const sequence: string[] = [];
			for (let step = 0; step < 6; step++) {
				const now = BASE + step * (INTERVAL_MS + 1);
				t.mock.timers.setTime(now);
				await coordinator.syncPresence(true, processes);
				const activity = required(activities.at(-1));
				const details = required(activity.details);
				const sessionId = required(details.split("|")[0]);
				const expectedActivity = required(expected.get(sessionId));
				assert.equal(details, expectedActivity.details(), `details for ${sessionId} at step ${step}`);
				assert.equal(activity.state, expectedActivity.state(now), `state for ${sessionId} at step ${step}`);
				sequence.push(sessionId);
			}
			assert.equal(new Set(sequence.slice(0, 3)).size, 3,
				`every live session must appear in one rotation cycle, got ${JSON.stringify(sequence)}`);
			assert.deepEqual(sequence.slice(3), sequence.slice(0, 3),
				`round-robin order must stay stable instead of reranking by activity or tokens, got ${JSON.stringify(sequence)}`);
			assert.equal(sequence.filter((id) => id === "local-session").length, 2, "local session stays in rotation");

			const departed: string[] = [];
			for (let step = 0; step < 4; step++) {
				const now = BASE + (6 + step) * (INTERVAL_MS + 1);
				t.mock.timers.setTime(now);
				await coordinator.syncPresence(true, [remoteA, local]);
				const activity = required(activities.at(-1));
				const sessionId = required(required(activity.details).split("|")[0]);
				assert.notEqual(sessionId, "remote-b", "a departed session must leave the rotation immediately");
				const expectedActivity = required(expected.get(sessionId));
				assert.equal(activity.details, expectedActivity.details());
				assert.equal(activity.state, expectedActivity.state(now));
				departed.push(sessionId);
			}
			assert.equal(new Set(departed.slice(0, 2)).size, 2, `remaining sessions must keep rotating, got ${JSON.stringify(departed)}`);
			assert.deepEqual(departed.slice(2), departed.slice(0, 2));
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("a single session still refreshes on periodic and event pushes past the switch deadline", { timeout: 15000 }, async (t) => {
	await isolated("flex-presence-single-refresh-", async () => {
		t.mock.timers.enable({ apis: ["Date"], now: BASE });
		t.after(() => t.mock.timers.reset());
		const { coordinator, internal, errors, entries, contextUsage } = makeHarness();
		const { activities } = connectPresence(internal);
		internal.configValue.presence.details = "{{sessionusage}}|{{contexttokens}}|{{contextpercent}}";
		internal.configValue.presence.state = "{{model}}";
		try {
			internal.sessionChildren.set("local-session", { totals: emptyTotals(), refreshedAt: Date.now() });
			internal.publishSelfProcess();
			const local = required(internal.self);
			internal.activeProcesses = () => [local];
			await coordinator.syncPresence(true, [local]);
			assert.equal(required(activities.at(-1)).details, `${fullTokens(500)}|${fullTokens(1234)}|12%`);

			t.mock.timers.setTime(BASE + INTERVAL_MS + 1);
			entries.push({
				type: "message", id: "local-entry-2", parentId: "local-entry",
				timestamp: new Date(BASE - 30_000).toISOString(),
				message: {
					role: "assistant", provider: "local-provider", model: "local-model",
					usage: usage(0, 0, 0, 200, 0.2),
				},
			});
			contextUsage.tokens = 1500;
			contextUsage.percent = 15;
			await coordinator.syncPresence(true, [local]);
			assert.equal(activities.length, 2, "a periodic push past the deadline must still refresh one session");
			assert.equal(required(activities.at(-1)).details, `${fullTokens(700)}|${fullTokens(1500)}|15%`);

			t.mock.timers.setTime(BASE + 2 * (INTERVAL_MS + 1));
			entries.push({
				type: "message", id: "local-entry-3", parentId: "local-entry-2",
				timestamp: new Date(BASE - 10_000).toISOString(),
				message: {
					role: "assistant", provider: "local-provider", model: "local-model",
					usage: usage(0, 0, 0, 100, 0.1),
				},
			});
			contextUsage.tokens = 1800;
			contextUsage.percent = 18;
			await internal.refreshRunState();
			assert.equal(activities.length, 3, "an event refresh past the deadline must still refresh one session");
			assert.equal(required(activities.at(-1)).details, `${fullTokens(800)}|${fullTokens(1800)}|18%`);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("the switch timer advances the owner's rotation on schedule", { timeout: 15000 }, async (t) => {
	await isolated("flex-presence-switch-timer-", async () => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: BASE });
		t.after(() => t.mock.timers.reset());
		const { coordinator, internal, errors } = makeHarness();
		const { activities } = connectPresence(internal);
		internal.configValue.presence.details = "{{session}}";
		internal.configValue.presence.state = "{{model}}";
		const remote = processInfo(4242, "remote-a", { sessionTokens: 100 });
		try {
			internal.sessionChildren.set("local-session", { totals: emptyTotals(), refreshedAt: Date.now() });
			internal.publishSelfProcess();
			const local = required(internal.self);
			internal.activeProcesses = () => [local, remote];
			await coordinator.syncPresence(true, [local, remote]);
			assert.equal(required(activities.at(-1)).details, "local-session");

			t.mock.timers.tick(INTERVAL_MS - 1);
			assert.equal(activities.length, 1, "the switch timer must not fire before the configured interval");
			t.mock.timers.tick(1);
			await internal.presenceRun;
			assert.equal(activities.length, 2, "the switch timer must render the next session");
			assert.equal(required(activities.at(-1)).details, "remote-a");

			t.mock.timers.tick(INTERVAL_MS);
			await internal.presenceRun;
			assert.equal(activities.length, 3);
			assert.equal(required(activities.at(-1)).details, "local-session");
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("real lock contention keeps one owner and hands presence to the next coordinator", { timeout: 15000 }, async () => {
	await isolated("flex-presence-handoff-", async () => {
		const first = makeHarness("owner-a");
		const second = makeHarness("owner-b");
		const firstPresence = connectPresence(first.internal);
		const secondPresence = connectPresence(second.internal);
		first.internal.configValue.presence.details = "{{session}}";
		second.internal.configValue.presence.details = "{{session}}";
		first.internal.configValue.presence.state = "{{model}}";
		second.internal.configValue.presence.state = "{{model}}";
		try {
			first.internal.sessionChildren.set("owner-a", { totals: emptyTotals(), refreshedAt: Date.now() });
			first.internal.publishSelfProcess();
			const firstLocal = required(first.internal.self);
			await first.coordinator.syncPresence(true, [firstLocal]);
			assert.equal(firstPresence.activities.length, 1);
			assert.equal(required(firstPresence.activities.at(-1)).details, "owner-a");
			const tokenA = readFileSync(presenceLockPath(), "utf8").trim();

			second.internal.sessionChildren.set("owner-b", { totals: emptyTotals(), refreshedAt: Date.now() });
			second.internal.publishSelfProcess();
			const secondLocal = required(second.internal.self);
			await second.coordinator.syncPresence(true, [secondLocal]);
			assert.equal(secondPresence.activities.length, 0, "the contended coordinator must not render");
			assert.equal(second.coordinator.effectivePresence().local, false);
			assert.equal(readFileSync(presenceLockPath(), "utf8").trim(), tokenA, "a live owner's lock must not be displaced");

			first.coordinator.dispose();
			await second.coordinator.syncPresence(true, [secondLocal]);
			assert.equal(secondPresence.activities.length, 1, "the surviving coordinator must take over after the owner leaves");
			assert.equal(required(secondPresence.activities.at(-1)).details, "owner-b");
			assert.equal(second.coordinator.effectivePresence().local, true);
			const tokenB = readFileSync(presenceLockPath(), "utf8").trim();
			assert.notEqual(tokenB, tokenA);
			assert.match(tokenB, new RegExp(`^${process.pid}:`));
			assert.deepEqual([...first.errors, ...second.errors], []);
		} finally {
			first.coordinator.dispose();
			second.coordinator.dispose();
		}
	});
});

test("deferred remote summaries skip departed sessions and render the newest same-PID snapshot", { timeout: 15000 }, async () => {
	await isolated("flex-presence-deferred-", async () => {
		const { coordinator, internal, errors } = makeHarness();
		const { activities } = connectPresence(internal);
		internal.configValue.presence.details = "{{session}}|{{sessionusage}}";
		internal.configValue.presence.state = "{{model}}";
		let calls = 0;
		let started!: () => void;
		let release!: (value: UsageStats) => void;
		const waiting = () => new Promise<void>((resolve) => { started = resolve; });
		internal.store.getSummary = () => {
			calls++;
			if (calls > 2) return Promise.resolve(stats(emptyTotals()));
			started();
			return new Promise<UsageStats>((resolve) => { release = resolve; });
		};
		try {
			let roster: ProcessInfo[] = [processInfo(4242, "departed", { sessionTokens: 111 })];
			internal.activeProcesses = () => roster;
			let began = waiting();
			const firstPush = coordinator.syncPresence(true);
			await began;
			roster = [];
			release(stats(emptyTotals()));
			await firstPush;
			assert.equal(activities.length, 0, "a departed remote snapshot must not render after its summary resolves");

			const stale = processInfo(4242, "stale", { sessionTokens: 222 });
			const fresh = processInfo(4242, "fresh", {
				sessionTokens: 999,
				updatedAt: BASE + 100,
				sessionCache: { input: 10, cacheRead: 90, cacheWrite: 0 },
			});
			roster = [stale];
			began = waiting();
			const secondPush = coordinator.syncPresence(true);
			await began;
			roster = [fresh];
			release(stats(emptyTotals()));
			await secondPush;
			assert.equal(activities.length, 1, "the replacement snapshot must render once the deferred summary resolves");
			assert.equal(required(activities.at(-1)).details, `fresh|${fullTokens(999)}`);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("panel presence metadata reports the real owner even when widget selection points at a remote window", { timeout: 15000 }, async (t) => {
	await isolated("flex-presence-owner-", async () => {
		t.mock.timers.enable({ apis: ["Date"], now: BASE });
		t.after(() => t.mock.timers.reset());
		const { coordinator, internal, errors } = makeHarness();
		const { config } = connectPresence(internal, { ...DEFAULT_CONFIG, source: "latest" });
		internal.configValue = config;
		try {
			await saveConfig(config);
			internal.reloadConfig();
			internal.sessionChildren.set("local-session", { totals: emptyTotals(), refreshedAt: Date.now() });
			internal.publishSelfProcess();
			const local = required(internal.self);
			const remote = processInfo(4242, "remote-a", {
				lastActivity: BASE + 1_000_000,
				sessionTokens: 100,
				presence: "off",
			});
			internal.activeProcesses = () => [local, remote];
			await coordinator.syncPresence(true, [local, remote]);
			internal.presence.state = "connected";
			const state = await coordinator.panelState();
			assert.equal(state.meta.isLocal, false, "widget selection favors the more recently active remote window");
			assert.equal(state.meta.selectedPid, remote.pid);
			assert.equal(state.presence.status, "connected", "presence metadata must follow the real Discord owner");
			assert.equal(state.presence.local, true, "the owner is local even though the widget points elsewhere");
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});
