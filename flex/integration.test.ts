import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	DefaultResourceLoader, SettingsManager,
	type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readConfig, updateConfig } from "../config.ts";
import { subagentDir } from "../paths.ts";
import { isolated } from "../tests/isolate.ts";
import settings from "../settings/index.ts";
import flex from "./index.ts";
import { listProcesses, publish, type ProcessInfo } from "./processes.ts";
import { FlexCoordinator } from "./activity-service.ts";
import { startWidgetServer } from "./widget.ts";
import { emptyTotals, type UsageTotals } from "../session.ts";
import { isRecord } from "../util.ts";

// lifecycle events use different payload shapes; this harness forwards them unchanged.
type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
const required = <T>(value: T | null | undefined): T => {
	assert.ok(value !== undefined && value !== null);
	return value;
};
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
	const server = createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		server.close(() => resolve(port));
	});
});
const waitFor = async (check: () => void, timeoutMs = 2000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
};

function harness() {
	const hooks = new Map<string, Hook[]>();
	const commands = new Map<string, Command>();
	const notifications: string[] = [];
	const choices: string[][] = [];
	const entries: object[] = [];
	const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
	const events = {
		on: (channel: string, handler: (payload: unknown) => void) => {
			const set = eventListeners.get(channel) ?? new Set();
			set.add(handler);
			eventListeners.set(channel, set);
			return () => {
				set.delete(handler);
				if (!set.size && eventListeners.get(channel) === set) eventListeners.delete(channel);
			};
		},
		emit: (channel: string, payload: unknown) => {
			for (const handler of [...(eventListeners.get(channel) ?? [])]) handler(payload);
		},
	};
	const pi = {
		events,
		on: (name: string, hook: Hook) => {
			const list = hooks.get(name) ?? [];
			list.push(hook);
			hooks.set(name, list);
			return () => {
				const index = list.indexOf(hook);
				if (index >= 0) list.splice(index, 1);
				if (!list.length && hooks.get(name) === list) hooks.delete(name);
			};
		},
		registerCommand: (name: string, command: Command) => commands.set(name, command),
	} as unknown as ExtensionAPI;
	const ctx = {
		mode: "rpc", hasUI: true, cwd: process.cwd(), thinkingLevel: "high",
		model: { id: "fixture", provider: "fixture" }, isIdle: () => true,
		getContextUsage: () => ({ tokens: 10, percent: 1, contextWindow: 1000 }),
		sessionManager: {
			getSessionDir: () => join(required(process.env.PI_CODING_AGENT_DIR), "sessions"),
			getSessionId: () => "fixture", getSessionName: () => "flex integration", getEntries: () => entries,
			getSessionFile: () => (ctx as unknown as { sessionFile?: string }).sessionFile,
			getEntryCount: () => entries.length,
		},
		ui: {
			notify: (message: string) => notifications.push(message),
			select: async (_title: string, labels: string[]) => { choices.push(labels); return undefined; },
		},
	} as unknown as ExtensionCommandContext;
	settings(pi);
	flex(pi);
	return {
		ctx, commands, notifications, choices, entries,
		listenerCount: (channel: string): number => eventListeners.get(channel)?.size ?? 0,
		emit: async (name: string, event: unknown = {}) => {
			for (const hook of [...(hooks.get(name) ?? [])]) await hook(event, ctx);
		},
	};
}

test("the bundle manifest exposes one golden-ratio entry", { timeout: 15000 }, async () => {
	await isolated("flex-integration-", async (root) => {
		const resources = new DefaultResourceLoader({
			cwd: root, agentDir: root, noContextFiles: true,
			settingsManager: SettingsManager.inMemory({ packages: [] }),
			additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
		});
		await resources.reload();
		assert.deepEqual(resources.getExtensions().errors, []);
		assert.equal(resources.getExtensions().extensions.length, 1);
		assert.deepEqual(listProcesses(), [], "loading extensions must not publish a window");
	});
});

test("both settings aliases route flex actions and preserve shared config", async () => {
	await isolated("flex-integration-", async () => {
		await updateConfig("agents", { persona: "fixture" });
		await updateConfig("flex", { presence: { enabled: false } });
		const app = harness();
		try {
			await app.emit("session_start");
			assert.equal(listProcesses().length, 1);
			const window = () => required(listProcesses()[0]);
			const before = window().lastActivity;
			await app.emit("input", { source: "interactive", text: "hello" });
			assert.ok(window().lastActivity > before);
			const lastInput = window().lastActivity;
			await app.emit("input", { source: "extension", text: "background" });
			assert.equal(window().lastActivity, lastInput);
			const gr = required(app.commands.get("gr"));
			await gr.handler("", app.ctx);
			assert.deepEqual(app.choices.at(-1), ["flex"]);
			assert.deepEqual(required(gr.getArgumentCompletions)("flex st"), [{ value: "flex stats", label: "stats" }, { value: "flex status", label: "status" }]);
			await gr.handler("flex off", app.ctx);
			await required(app.commands.get("golden-ratio")).handler("flex status", app.ctx);
			assert.match(required(app.notifications.at(-1)), /presence off/);
			const config = await readConfig();
			assert.deepEqual(config.agents, { persona: "fixture" });
			assert.ok(isRecord(config.flex) && isRecord(config.flex.presence));
			assert.equal(config.flex.presence.enabled, false);
		} finally { await app.emit("session_shutdown"); }
		assert.deepEqual(listProcesses(), [], "shutdown removes this window");
	});
});

test("session shutdown disposes the runtime and a fresh runtime publishes the window again", async () => {
	await isolated("flex-integration-", async () => {
		const app = harness();
		await app.emit("session_start");
		assert.equal(listProcesses().length, 1);
		assert.equal(app.listenerCount("golden-ratio:settings"), 1);
		await app.emit("session_shutdown");
		assert.deepEqual(listProcesses(), []);
		assert.equal(app.listenerCount("golden-ratio:settings"), 0, "settings listener disposed on shutdown");
		const next = harness();
		await next.emit("session_start");
		assert.equal(listProcesses().length, 1, "a fresh session runtime must publish again");
		await next.emit("session_shutdown");
		assert.deepEqual(listProcesses(), []);
	});
});

test("json sessions do not publish windows and can save flex config without timers", async () => {
	await isolated("flex-integration-", async (root) => {
		const app = harness();
		app.ctx = Object.assign(app.ctx, { mode: "json", hasUI: false });
		try {
			await app.emit("session_start");
			await required(app.commands.get("gr")).handler("flex off", app.ctx);
			assert.deepEqual(listProcesses(), []);
			await assert.rejects(readFile(join(root, "golden-ratio", "flex", "presence.pid")), { code: "ENOENT" });
			const config = await readConfig();
			assert.ok(isRecord(config.flex) && isRecord(config.flex.presence));
			assert.equal(config.flex.presence.enabled, false);
		} finally { await app.emit("session_shutdown"); }
	});
});

const panelUrl = async (app: ReturnType<typeof harness>): Promise<URL> => {
	const before = app.notifications.length;
	await required(app.commands.get("gr")).handler("flex open", app.ctx);
	const message = app.notifications.slice(before).find((text) => /panel opened · |^open https?:/.test(text));
	const url = /(https?:\/\/\S+)/.exec(message ?? "")?.[1];
	assert.ok(url, `expected a panel URL notification, got ${message ?? "none"}`);
	return new URL(url);
};

const panelFetch = (url: URL, path: string, body?: unknown): Promise<Response> => {
	const token = new URLSearchParams(url.hash.slice(1)).get("token") ?? "";
	return fetch(`${url.origin}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(3000),
	});
};

test("panel opens once for concurrent requests and closes a start resolved after stop", async () => {
	await isolated("flex-integration-", async () => {
		const app = harness();
		try {
			await app.emit("session_start");
			const gr = required(app.commands.get("gr"));
			const before = app.notifications.length;
			await Promise.all([
				gr.handler("flex open", app.ctx),
				gr.handler("flex open", app.ctx),
				gr.handler("flex open", app.ctx),
			]);
			const opened = app.notifications.slice(before).filter((text) => /panel opened · |^open https?:/.test(text));
			assert.equal(opened.length, 1, "only the single-flight winner announces the panel");
			const url = await panelUrl(app);
			assert.equal((await panelFetch(url, "/api/state")).status, 200);
			await app.emit("session_shutdown");
			await assert.rejects(panelFetch(url, "/api/state"));
			const next = harness();
			await next.emit("session_start");
			const afterRestart = next.notifications.length;
			const pending = required(next.commands.get("gr")).handler("flex open", next.ctx);
			await next.emit("session_shutdown");
			await pending;
			assert.equal(next.notifications.slice(afterRestart).filter((text) => /panel opened · |^open https?:/.test(text)).length, 0);
		} finally { await app.emit("session_shutdown"); }
	});
});

test("panel config patches merge only supplied leaves transactionally and legacy payloads still work", async () => {
	await isolated("flex-integration-", async () => {
		await updateConfig("flex", {
			presence: { enabled: false, details: "keep", state: "old", buttons: [{ label: "keep", url: "https://example.com" }] },
			widget: { enabled: false, port: 8791, key: "keep-key" },
			usage: { extraSessionDirs: ["/keep"] },
		});
		const app = harness();
		try {
			await app.emit("session_start");
			const url = await panelUrl(app);
			const [first, second] = await Promise.all([
				panelFetch(url, "/api/config", { patch: { presence: { details: "first" } } }),
				panelFetch(url, "/api/config", { patch: { presence: { state: "second" }, widget: { port: 8792 }, usage: { extraSessionDirs: ["/one", "/two"] } } }),
			]);
			assert.equal(first.status, 200);
			assert.equal(second.status, 200);
			let config = await readConfig();
			assert.ok(isRecord(config.flex) && isRecord(config.flex.presence) && isRecord(config.flex.widget) && isRecord(config.flex.usage));
			assert.equal(config.flex.presence.details, "first");
			assert.equal(config.flex.presence.state, "second");
			assert.equal(config.flex.presence.enabled, false);
			assert.deepEqual(config.flex.presence.buttons, [{ label: "keep", url: "https://example.com" }]);
			assert.equal(config.flex.widget.port, 8792);
			assert.equal(config.flex.widget.key, "keep-key");
			assert.deepEqual(config.flex.usage.extraSessionDirs, ["/one", "/two"]);
			const legacy = await panelFetch(url, "/api/config", {
				presence: { enabled: true, details: "legacy" },
				widget: { enabled: false, port: 8793 },
				usage: { extraSessionDirs: ["/legacy"] },
			});
			assert.equal(legacy.status, 200);
			config = await readConfig();
			assert.ok(isRecord(config.flex) && isRecord(config.flex.presence) && isRecord(config.flex.widget) && isRecord(config.flex.usage));
			assert.equal(config.flex.presence.details, "legacy");
			assert.equal(config.flex.presence.state, "second");
			assert.equal(config.flex.presence.enabled, true);
			assert.equal(config.flex.widget.port, 8793);
			assert.equal(config.flex.widget.key, "keep-key");
			assert.deepEqual(config.flex.usage.extraSessionDirs, ["/legacy"]);
		} finally { await app.emit("session_shutdown"); }
	});
});

test("live session totals include delegated child files and refresh on tree changes", async () => {
	await isolated("flex-integration-", async (root) => {
		const time = "2026-01-10T01:00:00.000Z";
		const parentFile = join(root, "sessions", "parent.jsonl");
		const childDir = subagentDir("fixture");
		await mkdir(join(root, "sessions"), { recursive: true });
		await mkdir(childDir, { recursive: true });
		const usage = (total: number, cost: number) => ({
			input: total, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: total, cost: { total: cost },
		});
		const assistant = (total: number, cost: number) => JSON.stringify({
			type: "message", id: "a", parentId: null, timestamp: time,
			message: { role: "assistant", provider: "p", model: "m", usage: usage(total, cost) },
		});
		await writeFile(parentFile, [
			JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: time, cwd: "/parent" }),
			assistant(100, 0.01),
		].join("\n"));
		const childFile = join(childDir, "child.jsonl");
		await writeFile(childFile, [
			JSON.stringify({ type: "session", version: 3, id: "child", timestamp: time, cwd: "/child", parentSession: parentFile }),
			assistant(200, 0.02),
		].join("\n"));
		const app = harness();
		Object.assign(app.ctx, { sessionFile: parentFile });
		app.entries.push({ type: "message", timestamp: time, message: { role: "assistant", provider: "p", model: "m", usage: usage(100, 0.01) } });
		try {
			await app.emit("session_start");
			await waitFor(() => assert.equal(required(listProcesses()[0]).sessionTokens, 300));
			await writeFile(childFile, [
				JSON.stringify({ type: "session", version: 3, id: "child", timestamp: time, cwd: "/child", parentSession: parentFile }),
				assistant(200, 0.02),
				assistant(50, 0.005),
			].join("\n"));
			await app.emit("session_tree", { newLeafId: null, oldLeafId: null });
			await waitFor(() => assert.equal(required(listProcesses()[0]).sessionTokens, 350));
			await app.emit("agent_start");
			assert.equal(required(listProcesses()[0]).streaming, true);
		} finally { await app.emit("session_shutdown"); }
	});
});

test("flex refresh invalidates usage caches and rebuilds the widget snapshot", { timeout: 15000 }, async () => {
	await isolated("flex-integration-refresh-", async (root) => {
		const port = await freePort();
		await updateConfig("flex", {
			presence: { enabled: false },
			widget: { enabled: true, port, key: "refresh-key" },
		});
		const time = "2026-01-10T01:00:00.000Z";
		const sessionDir = join(root, "sessions");
		await mkdir(sessionDir, { recursive: true });
		const app = harness();
		const widgetUrl = `http://127.0.0.1:${port}/api/widget.json?key=refresh-key`;
		const widget = async (): Promise<Record<string, unknown>> => {
			const deadline = Date.now() + 4000;
			for (;;) {
				try {
					const response = await fetch(widgetUrl, { signal: AbortSignal.timeout(1000) });
					if (response.ok) return await response.json() as Record<string, unknown>;
				} catch {}
				if (Date.now() >= deadline) throw new Error("widget endpoint did not become ready");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		try {
			await app.emit("session_start");
			const initial = await widget();
			const initialStats = initial.stats as { allTime: { total: number } };
			assert.equal(initialStats.allTime.total, 0);
			await writeFile(join(sessionDir, "fresh.jsonl"), [
				JSON.stringify({ type: "session", version: 3, id: "fresh", timestamp: time, cwd: "/fresh" }),
				JSON.stringify({
					type: "message", id: "m", parentId: null, timestamp: time,
					message: {
						role: "assistant", provider: "p", model: "m",
						usage: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 500, cost: { total: 0.05 } },
					},
				}),
			].join("\n"));
			await required(app.commands.get("gr")).handler("flex refresh", app.ctx);
			const refreshed = await widget();
			assert.equal((refreshed.stats as { allTime: { total: number } }).allTime.total, 500);
			assert.match(required(app.notifications.at(-1)), /500 tokens/);
		} finally { await app.emit("session_shutdown"); }
	});
});

test("child usage scans discard stale results across invalidation and same-id restart", { timeout: 10000 }, async () => {
	await isolated("flex-child-races-", async () => {
		const totals = (total: number): UsageTotals => ({ ...emptyTotals(), total, input: total });
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		let generation = 1;
		let active = true;
		let identityKey = "fixture-id";
		const ctx: any = {
			mode: "rpc", cwd: "/fixture",
			getContextUsage: () => ({ tokens: 1, percent: 0.1, contextWindow: 100 }),
			sessionManager: {
				getSessionId: () => "fixture",
				getEntries: () => [] as object[],
				getSessionName: () => "fixture",
				getSessionDir: () => join(required(process.env.PI_CODING_AGENT_DIR), "sessions"),
			},
			ui: { notify: () => {} },
		};
		const snapshot: any = {
			active: true, tracking: true, working: false, interactive: true,
			sessionId: "fixture", sessionName: "fixture", sessionFile: undefined,
			sessionDir: ctx.sessionManager.getSessionDir(), cwd: "/fixture", mode: "rpc",
			model: { id: "m", provider: "p" }, modelId: "m", provider: "p", thinking: "high",
			startedAt: Date.now(), lastActivity: 0, elapsedMs: 0, turns: 0,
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
			context: () => active ? ctx : undefined,
			identity: () => ({ key: identityKey, generation }),
			isCurrent: (id: any) => !!id && active && id.key === identityKey && id.generation === generation,
			setContext: () => {},
		};
		const errors: unknown[] = [];
		const coordinator = new FlexCoordinator({ facts, reportError: (error) => errors.push(error), clearError: () => {} });
		const internal = coordinator as any;
		try {
			const scans: Array<(value: UsageTotals) => void> = [];
			internal.scanChildTotals = (_sessionId: string) => new Promise<UsageTotals>((resolve) => { scans.push(resolve); });
			internal.sessionChildren.set("fixture", { totals: totals(100), refreshedAt: 1 });
			// publishSelfProcess starts child refreshes for the active session.
			internal.invalidateChildTotals();
			internal.publishSelfProcess();
			assert.equal(scans.length, 1);
			internal.invalidateChildTotals();
			internal.publishSelfProcess();
			assert.equal(scans.length, 1, "a running scan is not duplicated");
			scans[0]?.(totals(100));
			await tick(); await tick();
			assert.equal(scans.length, 2, "invalidation during a scan queues a follow-up");
			scans[1]?.(totals(200));
			await tick(); await tick();
			assert.equal(internal.self?.sessionTokens, 200);
			assert.equal(internal.sessionChildren.get("fixture")?.totals.total, 200);

			const restarts: Array<(value: UsageTotals) => void> = [];
			internal.scanChildTotals = (_sessionId: string) => new Promise<UsageTotals>((resolve) => { restarts.push(resolve); });
			internal.sessionChildren.set("fixture", { totals: totals(0), refreshedAt: 1 });
			internal.publishSelfProcess();
			assert.equal(restarts.length, 1);
			active = false;
			snapshot.active = false;
			snapshot.interactive = false;
			internal.endSession();
			identityKey = "fixture-id-2";
			generation = 2;
			active = true;
			snapshot.active = true;
			snapshot.interactive = true;
			internal.beginSession();
			assert.equal(restarts.length, 2, "the new generation starts its own scan");
			restarts[0]?.(totals(999));
			await tick(); await tick();
			assert.notEqual(internal.self?.sessionTokens, 999, "an old generation's scan must not land");
			restarts[1]?.(totals(50));
			await tick(); await tick();
			assert.equal(internal.self?.sessionTokens, 50);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

function fakeCoordinator() {
	const listeners = new Map<string, Set<(event: any) => unknown>>();
	const errors: unknown[] = [];
	const ctx: any = {
		mode: "rpc", cwd: "/fixture",
		getContextUsage: () => ({ tokens: 1, percent: 0.1, contextWindow: 100 }),
		sessionManager: {
			getSessionId: () => "fixture",
			getEntries: () => [] as object[],
			getSessionName: () => "fixture",
			getSessionDir: () => join(required(process.env.PI_CODING_AGENT_DIR), "sessions"),
		},
		ui: { notify: () => {} },
	};
	const snapshot: any = {
		active: true, tracking: true, working: false, interactive: true,
		sessionId: "fixture", sessionName: "fixture", sessionFile: undefined,
		sessionDir: ctx.sessionManager.getSessionDir(), cwd: "/fixture", mode: "rpc",
		model: { id: "m", provider: "p" }, modelId: "m", provider: "p", thinking: "high",
		startedAt: Date.now(), lastActivity: 100, elapsedMs: 0, turns: 0,
	};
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
		isCurrent: () => snapshot.active,
		setContext: () => {},
	};
	const coordinator = new FlexCoordinator({ facts, reportError: (error) => errors.push(error), clearError: () => {} });
	return { coordinator, internal: coordinator as any, errors, snapshot, ctx };
}

test("child scan failure keeps last-good totals and retries automatically", { timeout: 10000 }, async () => {
	await isolated("flex-child-retry-", async () => {
		const totals = (total: number): UsageTotals => ({ ...emptyTotals(), total, input: total });
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		const { coordinator, internal, errors } = fakeCoordinator();
		try {
			let scans = 0;
			internal.scanChildTotals = async () => {
				scans++;
				if (scans === 1) {
					internal.childRetry.add("fixture");
					return totals(100);
				}
				return totals(200);
			};
			internal.sessionChildren.set("fixture", { totals: totals(100), refreshedAt: 0 });
			internal.publishSelfProcess();
			await tick(); await tick();
			assert.equal(scans, 1);
			assert.equal(internal.sessionChildren.get("fixture")?.totals.total, 100);
			await new Promise((resolve) => setTimeout(resolve, 1200));
			await tick(); await tick();
			assert.equal(scans, 2, "a failed child scan schedules its own retry");
			assert.equal(internal.self?.sessionTokens, 200);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});

test("widget ownership handoff retries EADDRINUSE without reporting a collision error", { timeout: 10000 }, async () => {
	await isolated("flex-widget-handoff-", async () => {
		const port = await freePort();
		const oldOwner = await startWidgetServer({ port, key: "shared-key" });
		const other: ProcessInfo = {
			pid: process.ppid, sessionId: "other", sessionName: "other", model: "m", provider: "p",
			project: "p", cwd: "/other", branch: "", thinking: "high", contextPercent: null,
			sessionTokens: 0, sessionCost: 0, lastActivity: 0, startedAt: 1, updatedAt: 1,
			presence: "off", presenceError: "", widget: { running: true, port },
		};
		publish(other);
		const { coordinator, internal, errors } = fakeCoordinator();
		internal.configValue = { ...internal.configValue, widget: { enabled: true, port, key: "shared-key" } };
		try {
			internal.publishSelfProcess();
			await coordinator.syncWidget();
			assert.deepEqual(errors, [], "a handoff collision is not a user-facing error");
			assert.equal(internal.widgetError, "");
			assert.equal(coordinator.widgetStatusText(), "widget starting");
			oldOwner.close();
			await waitFor(() => assert.equal(Boolean(internal.widgetServer && !internal.widgetServer.closed()), true), 2500);
			assert.deepEqual(errors, []);
			assert.match(coordinator.widgetStatusText(), /^widget on · /);
		} finally {
			oldOwner.close();
			coordinator.dispose();
		}
	});
});

test("widget port collisions with non-Pi listeners still report an error", { timeout: 10000 }, async () => {
	await isolated("flex-widget-collision-", async () => {
		const port = await freePort();
		const blocker = createServer();
		await new Promise<void>((resolve, reject) => {
			blocker.once("error", reject);
			blocker.listen(port, "127.0.0.1", () => resolve());
		});
		const { coordinator, internal, errors } = fakeCoordinator();
		internal.configValue = { ...internal.configValue, widget: { enabled: true, port, key: "shared-key" } };
		try {
			internal.publishSelfProcess();
			await coordinator.syncWidget();
			assert.equal(errors.length, 1);
			assert.match(String(errors[0]), /EADDRINUSE/);
			assert.match(internal.widgetError, /EADDRINUSE/);
			assert.match(coordinator.widgetStatusText(), /^widget error \(/);
		} finally {
			coordinator.dispose();
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
		}
	});
});

test("stale presence pushes do not overwrite refreshed child totals", { timeout: 10000 }, async () => {
	await isolated("flex-child-push-", async () => {
		const totals = (total: number): UsageTotals => ({ ...emptyTotals(), total, input: total });
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		const { coordinator, internal, errors } = fakeCoordinator();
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
		const activities: Array<{ details?: string }> = [];
		internal.presence.start = () => {};
		internal.presence.setActivity = (activity: { details?: string }) => { activities.push(activity); };
		internal.lock.claim = () => true;
		const stats = {
			allTime: emptyTotals(), today: emptyTotals(), week: emptyTotals(), month: emptyTotals(), sessions: 0,
		};
		let firstSummary = true;
		let releaseSummary: ((value: unknown) => void) | undefined;
		internal.store.getSummary = () => firstSummary
			? new Promise((resolve) => { firstSummary = false; releaseSummary = resolve; })
			: Promise.resolve(stats);
		let resolveScan: ((value: UsageTotals) => void) | undefined;
		internal.scanChildTotals = () => new Promise<UsageTotals>((resolve) => { resolveScan = resolve; });
		try {
			internal.publishSelfProcess();
			await tick();
			const push = internal.syncPresence(true);
			await tick();
			assert.ok(releaseSummary, "presence push should be waiting on usage stats");
			resolveScan?.(totals(200));
			await tick(); await tick();
			assert.equal(internal.self?.sessionTokens, 200);
			releaseSummary(stats);
			await push;
			await waitFor(() => assert.ok(activities.length >= 1), 2000);
			assert.ok(activities.every((activity) => activity.details === "200"),
				`stale push leaked activity: ${JSON.stringify(activities)}`);
			assert.deepEqual(errors, []);
		} finally {
			coordinator.dispose();
		}
	});
});
