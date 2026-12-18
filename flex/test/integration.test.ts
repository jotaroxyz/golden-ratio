import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	DefaultResourceLoader, SettingsManager,
	type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readConfig, updateConfig } from "../../config.ts";
import settings from "../../settings/index.ts";
import flex from "../index.ts";
import { listProcesses } from "../processes.ts";
import { isRecord } from "../../util.ts";

// lifecycle events use different payload shapes; this harness forwards them unchanged.
type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
const required = <T>(value: T | null | undefined): T => {
	assert.ok(value !== undefined && value !== null);
	return value;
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
		},
		ui: {
			notify: (message: string) => notifications.push(message),
			select: async (_title: string, labels: string[]) => { choices.push(labels); return undefined; },
		},
	} as unknown as ExtensionCommandContext;
	settings(pi);
	flex(pi);
	return {
		ctx, commands, notifications, choices,
		emit: async (name: string, event: unknown = {}) => {
			for (const hook of hooks.get(name) ?? []) await hook(event, ctx);
		},
	};
}

async function isolated(run: (root: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "flex-integration-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try { await run(root); }
	finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
}

test("the bundle manifest exposes one golden-ratio entry", { timeout: 15000 }, async () => {
	await isolated(async (root) => {
		const resources = new DefaultResourceLoader({
			cwd: root, agentDir: root, noContextFiles: true,
			settingsManager: SettingsManager.inMemory({ packages: [] }),
			additionalExtensionPaths: [fileURLToPath(new URL("../../", import.meta.url))],
		});
		await resources.reload();
		assert.deepEqual(resources.getExtensions().errors, []);
		assert.equal(resources.getExtensions().extensions.length, 1);
		assert.deepEqual(listProcesses(), [], "loading extensions must not publish a window");
	});
});

test("both settings aliases route flex actions and preserve shared config", async () => {
	await isolated(async () => {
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
	await isolated(async () => {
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
	await isolated(async (root) => {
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
