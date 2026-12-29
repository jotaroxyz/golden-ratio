import assert from "node:assert/strict";
import { test } from "node:test";
import { applyConfigPatch, DEFAULT_CONFIG, DEFAULT_WIDGET, generateWidgetKey, loadConfigSnapshot, sanitizeConfig, sanitizePresence, sanitizeWidget, saveConfig } from "./config.ts";
import { buildPanelState } from "./panel-state.ts";
import { buildWidgetPayload, startWidgetServer, widgetLocalUrl, WIDGET_PATH } from "./widget.ts";
import { startPanel } from "./web/server.ts";
import type { UsageTotals } from "../session.ts";
import { isolated } from "../tests/isolate.ts";
import type { VariableContext } from "./variables.ts";

const totals = (overrides: Partial<UsageTotals> = {}): UsageTotals => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	reasoning: 0,
	total: 0,
	cost: 0,
	messages: 0,
	...overrides,
});

const context = (overrides: Partial<VariableContext> = {}): VariableContext => ({
	stats: {
		allTime: totals({ input: 100, cacheRead: 300, total: 1_240_000, cost: 3.5, messages: 10 }),
		month: totals({ total: 400_000 }),
		week: totals({ total: 90_000 }),
		today: totals({ total: 12_340, cost: 0.02 }),
		models: {},
		recentDays: [],
		sessions: 42,
		updatedAt: 1_700_000_000_000,
		streaks: { current: 3, longest: 9, activeDays: 20, bestDay: null, biggestSession: null },
	},
	model: "test-model",
	provider: "test-provider",
	project: "proj",
	cwd: "D:\\proj",
	session: totals({ total: 555, cost: 0.01 }),
	context: { tokens: 1234, percent: 12.34, window: 200_000 },
	startedAt: 1_700_000_000_000,
	now: new Date(1_700_000_060_000),
	...overrides,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

test("sanitizeWidget clamps port, strips key whitespace, and falls back to defaults", () => {
	assert.deepEqual(sanitizeWidget({}), DEFAULT_WIDGET);
	assert.equal(sanitizeWidget({ port: 12 }).port, 1024);
	assert.equal(sanitizeWidget({ port: 99_999 }).port, 65_535);
	assert.equal(sanitizeWidget({ port: "nope" }).port, DEFAULT_WIDGET.port);
	assert.equal(sanitizeWidget({ key: "  ab cd\tef " }).key, "abcdef");
	assert.equal(sanitizeWidget({ key: "k".repeat(200) }).key.length, 128);
	assert.equal(sanitizeWidget({ enabled: true }).enabled, true);
	assert.equal(sanitizeWidget({ enabled: "yes" }, { ...DEFAULT_WIDGET, enabled: true }).enabled, true);
	const config = sanitizeConfig({ widget: { enabled: true, port: 9000, key: "abc" } });
	assert.deepEqual(config.widget, { enabled: true, port: 9000, key: "abc" });
	assert.equal(sanitizeConfig({}).widget.enabled, false);
	assert.equal(DEFAULT_CONFIG.widget.enabled, false);
});

test("numeric config leaves reject coercible non-numeric JSON values", () => {
	const current = sanitizeConfig({ presence: { activityType: 3, updateIntervalSec: 42, sessionSwitchIntervalSec: 30 }, widget: { port: 9123 } });
	const invalidValues: unknown[] = [null, "", "  ", false, true, [], [2], {}, "Infinity", Number.NaN, Number.POSITIVE_INFINITY];
	for (const invalid of invalidValues) {
		const patched = applyConfigPatch(current, {
			presence: { activityType: invalid, updateIntervalSec: invalid, sessionSwitchIntervalSec: invalid },
			widget: { port: invalid },
		});
		assert.equal(patched.presence.activityType, 3, `activityType for ${JSON.stringify(invalid)}`);
		assert.equal(patched.presence.updateIntervalSec, 42, `interval for ${JSON.stringify(invalid)}`);
		assert.equal(patched.presence.sessionSwitchIntervalSec, 30, `switch interval for ${JSON.stringify(invalid)}`);
		assert.equal(patched.widget.port, 9123, `port for ${JSON.stringify(invalid)}`);
	}
	assert.equal(applyConfigPatch(current, { presence: { activityType: "2", updateIntervalSec: " 60 ", sessionSwitchIntervalSec: " 12 " }, widget: { port: " 9001 " } }).presence.activityType, 2);
	assert.equal(applyConfigPatch(current, { presence: { updateIntervalSec: " 60 " } }).presence.updateIntervalSec, 60);
	assert.equal(applyConfigPatch(current, { presence: { sessionSwitchIntervalSec: " 12 " } }).presence.sessionSwitchIntervalSec, 12);
	assert.equal(applyConfigPatch(current, { widget: { port: " 9001 " } }).widget.port, 9001);
	const direct = sanitizeConfig({ presence: { activityType: null, updateIntervalSec: null, sessionSwitchIntervalSec: null }, widget: { port: null } });
	assert.equal(direct.presence.activityType, DEFAULT_CONFIG.presence.activityType);
	assert.equal(direct.presence.updateIntervalSec, DEFAULT_CONFIG.presence.updateIntervalSec);
	assert.equal(direct.presence.sessionSwitchIntervalSec, 5);
	assert.equal(direct.widget.port, DEFAULT_CONFIG.widget.port);
	assert.equal(sanitizePresence({ activityType: null, updateIntervalSec: null }, { ...DEFAULT_CONFIG.presence, activityType: 3, updateIntervalSec: 42 }).activityType, 3);
	assert.equal(sanitizePresence({ sessionSwitchIntervalSec: 1 }).sessionSwitchIntervalSec, 5);
	assert.equal(sanitizePresence({ sessionSwitchIntervalSec: 99_999 }).sessionSwitchIntervalSec, 3600);
});

test("applyConfigPatch accepts a valid source and preserves the current source on invalid input", () => {
	const current = sanitizeConfig({ source: "longest" });
	assert.equal(applyConfigPatch(current, { source: "latest" }).source, "latest");
	assert.equal(applyConfigPatch(current, { source: "bogus" }).source, "longest");
	assert.equal(applyConfigPatch(current, { presence: { details: "x" } }).source, "longest");
});

test("saveConfig enforces the enabled-widget key invariant", async () => {
	await isolated("flex-config-save-", async () => {
		await saveConfig({
			...DEFAULT_CONFIG,
			widget: { ...DEFAULT_CONFIG.widget, enabled: true, port: 9000, key: "   " },
		});
		const saved = loadConfigSnapshot().config;
		assert.equal(saved.widget.enabled, true);
		assert.match(saved.widget.key, /^[0-9a-f]{64}$/);
	});
});

test("generateWidgetKey returns distinct 64-char hex secrets", () => {
	const first = generateWidgetKey();
	const second = generateWidgetKey();
	assert.match(first, /^[0-9a-f]{64}$/);
	assert.match(second, /^[0-9a-f]{64}$/);
	assert.notEqual(first, second);
});

test("buildWidgetPayload mirrors presence variables and keeps raw numbers nested", () => {
	const payload = buildWidgetPayload(context());
	assert.equal(payload.alltimeusage, "1,240,000");
	assert.equal(payload.alltimeusage_short, "1.24M");
	assert.equal(payload.model, "test-model");
	assert.equal(payload.streak, "3d");
	assert.equal(payload.sessions, "42");

	const stats = payload.stats;
	assert.ok(isRecord(stats));
	assert.deepEqual(stats.allTime, totals({ input: 100, cacheRead: 300, total: 1_240_000, cost: 3.5, messages: 10 }));
	assert.equal(isRecord(stats.today) && stats.today.total, 12_340);
	assert.equal(stats.sessions, 42);
	assert.equal(stats.updatedAt, "2023-11-14T22:13:20.000Z");

	assert.equal(isRecord(payload.sessionTotals) && payload.sessionTotals.total, 555);
	assert.deepEqual(payload.streaks, { current: 3, longest: 9, activeDays: 20 });
	assert.deepEqual(payload.context, { tokens: 1234, percent: 12.34, window: 200_000 });
	assert.equal(payload.cacheHitRate, 0.75);
	assert.equal(payload.updatedAt, "2023-11-14T22:13:20.000Z");
});

test("buildWidgetPayload reports missing context and cache data as null, not fabricated numbers", () => {
	const payload = buildWidgetPayload(context({
		stats: {
			allTime: totals({ total: 5 }),
			month: totals(),
			week: totals(),
			today: totals(),
			models: {},
			recentDays: [],
			sessions: 1,
			updatedAt: 0,
		},
		context: undefined,
	}));
	assert.deepEqual(payload.context, { tokens: null, percent: null, window: 0 });
	assert.equal(payload.cacheHitRate, null);
	assert.deepEqual(payload.streaks, { current: 0, longest: 0, activeDays: 0 });
});

test("widget server requires the key, serves the snapshot, and rejects wrong paths and methods", async () => {
	const server = await startWidgetServer({ port: 0, key: "secret-key" });
	const base = `http://127.0.0.1:${server.port}`;
	try {
		assert.ok(server.port > 1024);
		const warming = await fetch(`${base}${WIDGET_PATH}?key=secret-key`);
		assert.equal(warming.status, 503);

		server.setSnapshot({ stats: { allTime: { total: 42 } }, model: "m" });

		assert.equal((await fetch(`${base}${WIDGET_PATH}`)).status, 401);
		assert.equal((await fetch(`${base}${WIDGET_PATH}?key=wrong-key!`)).status, 401);
		assert.equal((await fetch(`${base}/elsewhere?key=secret-key`)).status, 404);
		assert.equal((await fetch(`${base}${WIDGET_PATH}?key=secret-key`, { method: "POST" })).status, 405);

		const head = await fetch(`${base}${WIDGET_PATH}?key=secret-key`, { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(await head.text(), "");

		const ready = await fetch(`${base}${WIDGET_PATH}?key=secret-key`);
		assert.equal(ready.status, 200);
		assert.match(ready.headers.get("content-type") ?? "", /application\/json/);
		assert.deepEqual(await ready.json(), { stats: { allTime: { total: 42 } }, model: "m" });
	} finally {
		server.close();
	}
	assert.equal(server.closed(), true);
});

test("panel state carries the widget endpoint and panel widget route rotates without a dep", async () => {
	const config = sanitizeConfig({ widget: { enabled: true, port: 9001, key: "abc123" } });
	const dto = buildPanelState({
		config,
		stats: context().stats,
		processes: [],
		local: true,
		presenceState: "off",
		widgetStatus: { running: true, snapshotAt: 1234 },
		startOfSession: 0,
		configPath: "config.json",
		cachePath: "usage.json",
		sessionDirs: [],
	});
	assert.equal(dto.widget.enabled, true);
	assert.equal(dto.widget.running, true);
	assert.equal(dto.widget.snapshotAt, 1234);
	assert.equal(dto.widget.url, widgetLocalUrl(9001, "abc123"));

	const selected = {
		pid: 999_999,
		sessionId: "remote",
		sessionName: "remote",
		model: "m",
		provider: "p",
		project: "proj",
		cwd: "/tmp/proj",
		branch: "main",
		thinking: "high",
		contextPercent: null,
		sessionTokens: 1,
		sessionCost: 0,
		lastActivity: 1,
		startedAt: 1,
		updatedAt: 1,
		presence: "off" as const,
		presenceError: "",
		widget: { running: true, snapshotAt: 2345 },
	};
	const remote = buildPanelState({
		config,
		stats: context().stats,
		processes: [selected],
		selected,
		local: false,
		presenceState: "off",
		widgetStatus: { running: false },
		startOfSession: 0,
		configPath: "config.json",
		cachePath: "usage.json",
		sessionDirs: [],
	});
	assert.equal(remote.widget.running, true, "non-selected panel reports the selected owner's widget runtime");
	assert.equal(remote.widget.snapshotAt, 2345);
	const effective = buildPanelState({
		config,
		stats: context().stats,
		processes: [selected],
		selected,
		local: false,
		presenceState: "off",
		effectiveWidget: { running: false, error: "remote failure", snapshotAt: 3456 },
		startOfSession: 0,
		configPath: "config.json",
		cachePath: "usage.json",
		sessionDirs: [],
	});
	assert.equal(effective.widget.running, false);
	assert.equal(effective.widget.error, "remote failure");
	assert.equal(effective.widget.snapshotAt, 3456);

	const bare = buildPanelState({
		config: DEFAULT_CONFIG,
		stats: context().stats,
		processes: [],
		local: true,
		presenceState: "off",
		startOfSession: 0,
		configPath: "config.json",
		cachePath: "usage.json",
		sessionDirs: [],
	});
	assert.equal(bare.widget.running, false);
	assert.equal(bare.widget.url, "");

	const panelToken = (url: string) => new URLSearchParams(new URL(url).hash.replace(/^#/, "")).get("token") ?? "";
	const widgetPost = (token: string) => ({
		method: "POST",
		headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
		body: JSON.stringify({ action: "regenerate" }),
	});
	const panel = await startPanel({ state: async () => ({ ok: true }), save: async () => ({ ok: true }), source: async () => ({ ok: true }), reconnect: () => {} });
	const url = new URL(panel.url);
	try {
		const token = panelToken(panel.url);
		assert.ok(token);
		assert.equal(url.searchParams.get("token"), null);
		assert.match(panel.url, /#token=/);
		const unauthenticated = await fetch(`${url.origin}/api/widget`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "regenerate" }),
		});
		assert.equal(unauthenticated.status, 403);
		assert.equal((await fetch(`${url.origin}/api/widget?token=${encodeURIComponent(token)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "regenerate" }),
		})).status, 403, "tokens in URLs must not authenticate");
		const missing = await fetch(`${url.origin}/api/widget`, widgetPost(token));
		assert.equal(missing.status, 501);
	} finally {
		panel.close();
	}

	const rotating = await startPanel({
		state: async () => ({ ok: true }),
		save: async () => ({ ok: true }),
		source: async () => ({ ok: true }),
		widget: async () => ({ ok: true, key: "rotated" }),
		reconnect: () => {},
	});
	const rotatingUrl = new URL(rotating.url);
	try {
		const token = panelToken(rotating.url);
		assert.ok(token);
		assert.equal(rotatingUrl.searchParams.get("token"), null);
		const rotated = await fetch(`${rotatingUrl.origin}/api/widget`, widgetPost(token));
		assert.equal(rotated.status, 200);
		assert.deepEqual(await rotated.json(), { ok: true, key: "rotated" });
	} finally {
		rotating.close();
	}
});
