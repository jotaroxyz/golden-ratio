import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { listProcesses } from "./processes.ts";
import { isRecord } from "../util.ts";

// lifecycle events use different payload shapes; this harness forwards them unchanged.
type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
const required = <T>(value: T | null | undefined): T => {
	assert.ok(value !== undefined && value !== null);
	return value;
};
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
	const pi = {
		events: new EventEmitter(),
		on: (name: string, hook: Hook) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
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
		emit: async (name: string, event: unknown = {}) => {
			for (const hook of hooks.get(name) ?? []) await hook(event, ctx);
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

test("a session restart resets shutdown state and publishes the window again", async () => {
	await isolated("flex-integration-", async () => {
		const app = harness();
		await app.emit("session_start");
		assert.equal(listProcesses().length, 1);
		await app.emit("session_shutdown");
		assert.deepEqual(listProcesses(), []);
		await app.emit("session_start");
		assert.equal(listProcesses().length, 1, "a reused extension instance must publish again after shutdown");
		await app.emit("session_shutdown");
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
			await app.emit("session_start");
			const afterRestart = app.notifications.length;
			const pending = gr.handler("flex open", app.ctx);
			await app.emit("session_shutdown");
			await pending;
			assert.equal(app.notifications.slice(afterRestart).filter((text) => /panel opened · |^open https?:/.test(text)).length, 0);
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
