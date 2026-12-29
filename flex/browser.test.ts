import assert from "node:assert/strict";
import { test } from "node:test";
import { compactTokens } from "./web/client/format.js";
import { cacheHitRate, mixBreakdown } from "./web/client/metrics.js";
import type { PanelState } from "./panel-state.ts";
import { emptyTotals } from "../session.ts";
import { buildSessionReview, type SessionSummary, type SessionToolUsage } from "./session-stats.ts";
import { at, browser, child, flush, styles, snapshot, type EventFields } from "../tests/flex-dom.ts";

test("dashboard reads the token from the URL hash, strips only the token, and authenticates API calls", async () => {
	const ui = browser();
	assert.equal(ui.location.hash, "#keep=1");
	assert.equal(ui.location.search, "");
	assert.equal(ui.replaced.length, 1);
	const replacedUrl = ui.replaced[0];
	assert.equal(replacedUrl, "/#keep=1");
	assert.equal(replacedUrl.includes("token"), false);
	await ui.reply(snapshot());
	const initial = ui.requests[0];
	assert.ok(initial);
	assert.equal(initial.path, "/api/state");
	assert.equal(initial.method, "GET");
	assert.equal(initial.headers.Authorization, "Bearer test");
	assert.equal(initial.path.includes("token"), false);
	ui.element("reload").click();
	const reload = ui.requests.at(-1);
	assert.ok(reload);
	assert.equal(reload.path, "/api/state");
	assert.equal(reload.headers.Authorization, "Bearer test");
	await ui.reply(snapshot());
	ui.element("save").click();
	const saveRequest = ui.requests.at(-1);
	assert.ok(saveRequest);
	assert.equal(saveRequest.path, "/api/config");
	assert.equal(saveRequest.method, "POST");
	assert.equal(saveRequest.headers.Authorization, "Bearer test");
	assert.equal(saveRequest.headers["content-type"], "application/json");
	await ui.reply({ ok: true });
	await ui.reply(snapshot());
	assert.equal(ui.requests.every((request) => request.headers.Authorization === "Bearer test"), true);
	assert.equal(ui.requests.every((request) => !request.path.includes("token")), true);
});

test("bars reuse nodes at fixed counts and refresh hover data, zero markers, highlights, and totals", async () => {
	const ui = browser();
	await ui.reply(snapshot()); ui.frames();
	const chart = ui.element("chart");
	const first = at(chart, 0), second = at(chart, 1), last = at(chart, 2);
	assert.equal(chart.children.length, 3);
	assert.equal(child(first, "i").style.transform, "scaleY(0.01325)");
	assert.equal(first.classList.contains("zero"), true);
	assert.equal(last.classList.contains("today"), true);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	assert.equal(ui.element("chart-summary").textContent, "peak 200 (2026-01-03) · avg 150/active day");
	assert.equal(chart.getAttribute("aria-label"), "token usage bar chart for all time, 300 tokens total");
	ui.element("reload").click(); await ui.reply(snapshot([50, 0, 100]));
	assert.equal(at(chart, 0), first); assert.equal(at(chart, 1), second); assert.equal(at(chart, 2), last);
	assert.equal(first.classList.contains("zero"), false);
	assert.equal(second.classList.contains("zero"), true);
	assert.equal(child(first, "i").style.transform, "scaleY(0.50000)");
	first.emit("pointerenter"); assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 50 tokens · $0.50 · 1 turn");
	first.emit("pointerleave"); assert.match(ui.element("chart-readout").textContent, /^2026-01-03 · 100 tokens/);
	ui.period("week");
	assert.equal(child(first, "i").writes.at(-1)?.ready, true);
	assert.equal(ui.timers.size, 0);
});

test("bars append, shrink, empty, and switch dense ranges through one DOM lifecycle", async () => {
	const ui = browser(); await ui.reply(snapshot());
	const chart = ui.element("chart"), first = at(chart, 0), removed = at(chart, 2);
	for (const count of [7, 30, 365, 2, 0, 1]) {
		ui.element("reload").click(); await ui.reply(snapshot(Array.from({ length: count }, (_, i) => i)));
		assert.equal(chart.children.length, count);
		if (count > 0 && count !== 1) assert.equal(at(chart, 0), first);
		assert.equal(chart.classList.contains("ultra-dense"), count > 240);
		assert.equal(chart.classList.contains("dense"), count > 90 && count <= 240);
		assert.equal(ui.timers.size, 0);
	}
	assert.equal(removed.parentElement, null);
	ui.element("reload").click(); await ui.reply(snapshot([]));
	assert.equal(ui.element("chart-readout").textContent, "");
	assert.equal(ui.element("chart-summary").textContent, "no activity recorded");
	assert.equal(ui.element("axis-left").textContent, "start");
	ui.element("reload").click(); await ui.reply(snapshot([0, 0]));
	assert.equal(chart.querySelectorAll(".zero").length, 2);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 0 tokens · $0");
	assert.equal(ui.element("chart-summary").textContent, "no activity recorded");
});

test("animated range changes reuse columns while growing and shrinking without deferred cleanup", async () => {
	const ui = browser(); await ui.reply(snapshot(Array.from({ length: 365 }, (_, i) => i)));
	const chart = ui.element("chart"), first = at(chart, 0);
	for (const [period, count] of [["week", 7], ["month", 30], ["today", 24], ["allTime", 365]] as const) {
		ui.period(period);
		assert.equal(chart.children.length, count);
		assert.equal(at(chart, 0), first);
		for (const bar of chart.children) assert.equal(child(bar, "i").writes.at(-1)?.ready, true);
		assert.equal(chart.querySelectorAll(".today").length, 1);
		assert.equal(ui.timers.size, 0);
	}
});

test("reduced motion writes final bar and table transforms with transitions disabled", async () => {
	const ui = browser(true); await ui.reply(snapshot());
	ui.period("week");
	const fill = child(at(ui.element("chart"), 1), "i");
	assert.equal(fill.writes.at(-1)?.ready, false);
	assert.equal(fill.style.transform, "scaleY(0.50000)");
	assert.equal(ui.element("chart").classList.contains("ready"), true);
	const meter = child(at(ui.element("models"), 0), ".model-fill");
	assert.equal(meter.writes.at(-1)?.ready, false);
	ui.choose("chartType", "cumulative");
	assert.equal(child(ui.element("chart"), "svg").classList.contains("reveal"), false);
	ui.choose("chartType", "heatmap");
	assert.equal(ui.element("heatmap-wrap").classList.contains("panel-enter"), false);
	assert.match(styles, /\.chart\.ready \.bar i\s*\{\s*transition:\s*transform/);
	assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
});

test("model and project columns share updates, top-ten expansion, per-period data, and empty recovery", async () => {
	const ui = browser(); const initial = snapshot();
	initial.stats.modelsByPeriod = { allTime: initial.stats.models, today: [], week: [{ model: "weekly", total: 100, messages: 4, cost: 0.25 }], month: initial.stats.models };
	initial.stats.projectsByPeriod = { allTime: initial.stats.projects, today: [], week: initial.stats.projects, month: initial.stats.projects };
	await ui.reply(initial);
	const body = ui.element("models"), first = at(body, 0);
	assert.equal(body.children.length, 10);
	assert.deepEqual(first.children.map((cell) => cell.textContent), ["model-0", "40%", "1", "120", "$0.50"]);
	assert.equal(ui.element("models-toggle").textContent, "show all 12 models");
	ui.element("models-toggle").click(); assert.equal(body.children.length, 12); assert.equal(at(body, 0), first);
	ui.element("models-toggle").click(); assert.equal(body.children.length, 10);
	ui.period("week"); assert.equal(body.children.length, 1); assert.equal(at(body, 0), first);
	assert.equal(child(first, ".model-name").textContent, "weekly");
	assert.equal(child(first, ".model-fill").writes.at(-1)?.ready, true);
	ui.choose("breakdownView", "projects");
	assert.deepEqual(at(ui.element("models-head"), 0).children.map((cell) => cell.textContent), ["project", "share", "sessions", "turns", "tokens", "cost"]);
	assert.deepEqual(at(body, 0).children.map((cell) => cell.textContent), ["alpha", "60%", "3", "2", "180", "$1.80"]);
	ui.choose("breakdownView", "models"); ui.period("today");
	assert.equal(body.children.length, 1); assert.equal(at(at(body, 0), 0).colSpan, 5);
	assert.equal(body.textContent, "no models in today");
	ui.choose("breakdownView", "projects");
	assert.equal(body.textContent, "no projects in today"); assert.equal(at(at(body, 0), 0).colSpan, 6);
	ui.choose("breakdownView", "models");
	ui.period("week"); assert.equal(body.children.length, 1); assert.equal(child(body, ".model-name").textContent, "weekly");
	assert.equal(ui.timers.size, 0);
});

test("all chart types retain readouts and recover bars after navigation; PNG exports still run", async () => {
	const ui = browser(); await ui.reply(snapshot());
	ui.choose("chartType", "cumulative");
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 300 cumulative (+200)");
	at(child(ui.element("chart"), ".svg-hits"), 1).emit("pointerenter");
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 cumulative (+100)");
	ui.choose("chartType", "heatmap"); assert.equal(ui.element("chart-wrap").hidden, true);
	assert.equal(ui.element("heatmap-wrap").querySelectorAll(".hm-sq").filter((sq) => !sq.classList.contains("empty")).length, 3);
	ui.choose("chartType", "rhythm"); assert.equal(ui.element("rhythm-wrap").querySelectorAll(".rh-bar").length, 24);
	assert.equal(ui.element("chart-readout").textContent, "no activity recorded");
	const updated = snapshot();
	updated.stats.rhythm = { hours: Array.from({ length: 24 }, (_, h) => h === 3 ? 100 : 0), weekdays: [0, 200, 0, 0, 0, 0, 0] };
	const hour = at(child(ui.element("rhythm-wrap"), ".rhythm-hours"), 3);
	ui.element("reload").click(); await ui.reply(updated);
	hour.emit("pointerenter"); assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 100 tokens (100.0%)");
	hour.emit("pointerleave"); assert.equal(ui.element("chart-readout").textContent, "peak 03:00 (100) · Mon (200)");
	ui.choose("chartType", "bars"); assert.equal(ui.element("chart").children.length, 3); assert.equal(ui.element("rhythm-wrap").children.length, 0);
	ui.period("today"); assert.equal(ui.element("chart").children.length, 24);
	assert.equal(ui.element("chart").querySelectorAll(".today").length, 1);
	ui.element("nav-next").click(); assert.equal(ui.element("page-usage").inert, true); assert.equal(ui.element("page-sessions").inert, false); assert.equal(ui.element("page-presence").inert, true);
	ui.element("nav-next").click(); assert.equal(ui.element("page-presence").inert, false); assert.equal(ui.element("page-sessions").inert, true);
	ui.element("nav-prev").click(); assert.equal(ui.element("page-presence").inert, true); assert.equal(ui.element("page-sessions").inert, false);
	ui.element("nav-prev").click(); assert.equal(ui.element("page-usage").inert, false);
	ui.element("export-card").click(); assert.equal(ui.element("card-modal").hidden, false);
	assert.equal(ui.element("card-canvas").width, 2400); assert.equal(ui.element("card-canvas").height, 1260); assert.ok(ui.cardText.includes("300"));
	ui.element("card-download").click(); assert.equal(ui.downloads[0]?.type, "image/png");
	ui.element("card-copy").click(); await flush(); assert.equal(ui.clipboard[0]?.["image/png"]?.type, "image/png");
	assert.equal(ui.element("card-status").textContent, "copied to clipboard");
});


test("sessions page switches scopes, renders tool and breakdown tables, and expands last-20 rows", async () => {
	const ui = browser();
	const initial = snapshot();
	const now = Date.now();
	const day = 86_400_000;
	const tool = (calls: number, errors = 0, durationMs = 0): SessionToolUsage => ({ calls, errors, durationMs });
	const alphaTools: Record<string, SessionToolUsage> = {
		read: tool(3, 1, 120_000), edit: tool(1, 0, 1_000),
		...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`tool-${index}`, tool(1, 0, 1_000)])),
	};
	const makeSession = (
		id: string, label: string, daysAgo: number, total: number, cost: number, turns: number,
		tools: Record<string, SessionToolUsage>, extra: Partial<SessionSummary> = {},
	): SessionSummary => ({
		id, project: `/p/${label}`, label,
		startedAt: now - daysAgo * day - 3_600_000, endedAt: now - daysAgo * day,
		totals: { ...emptyTotals(), input: 100, cacheRead: 850, cacheWrite: 50, total, cost, messages: turns },
		models: { "p/m": { total, cost, messages: turns } },
		tools, userMessages: 2, assistantMs: 4_000, longestRun: 3, peakContext: 50_000, compactions: 1,
		assistantOutput: true, stops: { stop: 1 }, activeDays: 1, ...extra,
	});
	const sessions: SessionSummary[] = [
		makeSession("a", "alpha", 0, 3000, 0.3, 6, alphaTools, { longestRun: 5, peakContext: 70_000, compactions: 2 }),
		makeSession("b", "beta", 1, 1000, 0.1, 2, { bash: tool(2, 0, 60_000) }),
		makeSession("c", "gamma", 10, 200, 0.02, 1, {}),
		...Array.from({ length: 5 }, (_, index) => makeSession(`old-${index}`, "old", 40 + index, 10, 0.002, 1, {})),
	];
	initial.sessions = buildSessionReview(sessions, new Date());
	await ui.reply(initial);

	assert.equal(ui.element("session-periods").querySelectorAll(".period").length, 4);
	assert.equal(ui.element("session-counts").querySelectorAll(".period").length, 3);
	assert.equal(ui.element("session-hero-count").textContent, "8");
	assert.equal(ui.element("session-hero-cost").textContent, "$0.43");
	assert.match(ui.element("session-hero-sub").textContent, /14 turns · 16 tool calls · 16 prompts/);
	const allTimeCard = child(ui.element("session-periods"), '.period[data-scope="allTime"]');
	assert.equal(allTimeCard.dataset.active, "true");
	const last7Card = child(ui.element("session-counts"), '.period[data-scope="last7"]');
	assert.equal(child(last7Card, ".p-value").textContent, "7");

	const records = ui.element("session-records");
	assert.equal(records.children.length, 12);
	assert.match(records.textContent, /cache hit/);
	assert.match(records.textContent, /autonomy/);
	assert.match(records.textContent, /peak context/);
	const timeBox = ui.element("session-time");
	assert.equal(timeBox.querySelectorAll(".tl-seg").length, 3);
	assert.match(timeBox.textContent, /wall time/);

	const toolsBody = ui.element("session-tools");
	assert.equal(toolsBody.children.length, 10);
	assert.deepEqual(at(toolsBody, 0).children.map((cell) => cell.textContent), ["read", "19%", "3", "1", "40s", "2m"]);
	assert.equal(ui.element("session-tools-toggle").textContent, "show all 13 tools");
	assert.equal(ui.element("session-tools-toggle").hidden, false);
	ui.element("session-tools-toggle").click();
	assert.equal(toolsBody.children.length, 13);
	assert.equal(ui.element("session-tools-toggle").textContent, "show top 10");
	ui.element("session-tools-toggle").click();
	assert.equal(toolsBody.children.length, 10);

	const breakdownBody = ui.element("session-breakdown");
	assert.deepEqual(at(ui.element("session-breakdown-head"), 0).children.map((cell) => cell.textContent), ["project", "share", "sessions", "turns", "tools", "tokens", "cost"]);
	assert.deepEqual(at(breakdownBody, 0).children.map((cell) => cell.textContent), ["alpha", "71%", "1", "6", "14", "3k", "$0.30"]);
	ui.choose("sessionBreakdown", "models");
	assert.deepEqual(at(ui.element("session-breakdown-head"), 0).children.map((cell) => cell.textContent), ["model", "share", "sessions", "turns", "tokens", "cost"]);
	assert.deepEqual(at(breakdownBody, 0).children.map((cell) => cell.textContent), ["p/m", "100%", "8", "14", "4.3k", "$0.43"]);

	const list = ui.element("session-list");
	assert.equal(list.children.length, 9);
	assert.match(ui.element("session-list-count").textContent, /8 of 8 sessions/);
	const firstEntry = at(list, 1);
	const firstRow = child(firstEntry, ".session-row");
	const secondEntry = at(list, 2);
	const secondRow = child(secondEntry, ".session-row");
	firstRow.click();
	assert.equal(firstRow.getAttribute("aria-expanded"), "true");
	const firstDetail = child(firstEntry, ".session-detail");
	assert.equal(firstDetail.hidden, false);
	assert.match(firstDetail.textContent, /timing/);
	assert.match(firstDetail.textContent, /unattended run/);
	assert.match(firstDetail.textContent, /tools · 14 calls · 1 errors/);
	assert.match(firstDetail.textContent, /peak context/);
	secondRow.click();
	assert.equal(firstRow.getAttribute("aria-expanded"), "false");
	assert.equal(firstDetail.hidden, true);
	const secondDetail = child(secondEntry, ".session-detail");
	assert.equal(secondDetail.hidden, false);
	secondRow.click();
	assert.equal(secondDetail.hidden, true);

	last7Card.click();
	assert.equal(last7Card.dataset.active, "true");
	assert.equal(allTimeCard.dataset.active, "false");
	assert.equal(ui.element("session-hero-count").textContent, "7");
	const todayCard = child(ui.element("session-periods"), '.period[data-scope="today"]');
	todayCard.click();
	assert.equal(todayCard.dataset.active, "true");
	assert.equal(last7Card.dataset.active, "false");
	assert.equal(ui.element("session-hero-count").textContent, "1");
	assert.equal(ui.element("session-tools").children.length, 10);

	ui.element("nav-next").click();
	assert.equal(ui.element("page-sessions").inert, false);
	assert.equal(ui.element("page-presence").inert, true);
	const sessionTab = ui.document.querySelector('[data-page-tab="1"]');
	assert.ok(sessionTab);
	assert.equal(sessionTab.getAttribute("aria-current"), "page");
	assert.equal(sessionTab.getAttribute("aria-selected") ?? null, null);
});

test("reloads and save completion retain form edits made during a request", async () => {
	const ui = browser(); await ui.reply(snapshot());
	ui.element("details").value = "first draft"; ui.element("details").emit("input");
	ui.element("reload").click(); await ui.reply(snapshot([20, 30]));
	assert.equal(ui.element("details").value, "first draft");
	ui.element("save").click();
	assert.deepEqual(ui.requests.at(-1)?.body, { patch: { presence: { details: "first draft" } } });
	ui.element("details").value = "newer draft"; ui.element("details").emit("input");
	await ui.reply({ ok: true });
	assert.equal(ui.element("details").value, "newer draft");
	assert.equal(ui.element("save-status").textContent, "unsaved changes");
	assert.equal(ui.element("savebar").dataset.dirty, "true");
	ui.element("save").click();
	assert.deepEqual(ui.requests.at(-1)?.body, { patch: { presence: { details: "newer draft" } } });
	await ui.reply({ ok: true });
	await ui.reply(snapshot());
	assert.equal(ui.element("save-status").textContent, "saved");
});

test("button and widget edits mark dirty, update preview, and send leaf patches", async () => {
	const ui = browser(); await ui.reply(snapshot());
	const label = ui.element("btn1Label"), url = ui.element("btn1Url");
	label.value = "Play"; label.emit("input");
	url.value = "https://example.com"; url.emit("input");
	assert.equal(ui.element("savebar").dataset.visible, "true");
	assert.equal(ui.element("savebar").dataset.dirty, "true");
	assert.equal(ui.element("save-status").textContent, "unsaved changes");
	assert.equal(ui.element("preview-buttons").textContent, "Play");
	assert.equal(ui.element("preview-empty").style.display, "none");
	const port = ui.element("widget-port");
	port.value = "9001"; port.emit("input");
	ui.element("save").click();
	const request = ui.requests.at(-1);
	assert.ok(request);
	assert.equal(request.path, "/api/config");
	assert.deepEqual(request.body, { patch: { presence: { buttons: [{ label: "Play", url: "https://example.com" }] }, widget: { port: 9001 } } });
	await ui.reply({ ok: true });
	assert.equal(ui.requests.at(-1)?.path, "/api/state");
	await ui.reply(snapshot());
	assert.equal(ui.element("savebar").dataset.dirty, "false");
	assert.equal(ui.element("save-status").textContent, "saved");
});

test("in-flight state loads preserve edits and stale responses are discarded", async () => {
	const ui = browser(); await ui.reply(snapshot());
	ui.element("reload").click();
	ui.element("details").value = "edited mid-load"; ui.element("details").emit("input");
	await ui.reply(snapshot([20, 30]));
	assert.equal(ui.element("details").value, "edited mid-load");
	assert.equal(ui.element("savebar").dataset.dirty, "true");
	assert.equal(ui.element("save-status").textContent, "unsaved changes");

	const stale = browser(); await stale.reply(snapshot());
	stale.element("reload").click();
	stale.element("reload").click();
	await stale.answer(snapshot([70, 80]), 1);
	assert.equal(stale.element("chart-summary").textContent, "peak 80 (2026-01-02) · avg 75/active day");
	await stale.answer(snapshot([5, 6]), 0);
	assert.equal(stale.element("chart-summary").textContent, "peak 80 (2026-01-02) · avg 75/active day");
});

test("source switches roll back on failure and ignore stale state responses", async () => {
	const ui = browser(); await ui.reply(snapshot());
	ui.choose("source", "longest");
	assert.deepEqual(ui.requests.at(-1)?.body, { source: "longest" });
	await ui.answer({ ok: false, error: "nope" });
	assert.equal(ui.document.querySelector('input[name="source"][value="latest"]')?.checked, true);
	assert.equal(ui.document.querySelector('input[name="source"][value="longest"]')?.checked, false);
	assert.equal(ui.element("save-status").textContent, "nope");
	ui.choose("source", "longest");
	await ui.answer({ ok: true });
	assert.equal(ui.requests.at(-1)?.path, "/api/state");
	ui.choose("source", "latest");
	await ui.answer({ ok: true }, 1);
	assert.equal(ui.requests.at(-1)?.path, "/api/state");
	const latest = snapshot(); latest.meta.source = "latest";
	await ui.answer(latest, 1);
	assert.equal(ui.document.querySelector('input[name="source"][value="latest"]')?.checked, true);
	const previous = snapshot(); previous.meta.source = "longest";
	await ui.answer(previous, 0);
	assert.equal(ui.document.querySelector('input[name="source"][value="latest"]')?.checked, true);
});

test("charts span single-point cumulative paths, prefer non-empty allDays, and enable rhythm transitions first", async () => {
	const single = browser(); await single.reply(snapshot([100]));
	single.choose("chartType", "cumulative");
	const paths = single.element("chart").querySelectorAll("path");
	assert.match(paths[1]?.getAttribute("d") ?? "", /^M0\.00,.* L600\.00,/);
	single.choose("chartType", "rhythm");
	assert.equal(child(at(child(single.element("rhythm-wrap"), ".rhythm-hours"), 3), "i").writes.at(-1)?.ready, true);
	assert.equal(child(child(single.element("rhythm-wrap"), ".rhythm-days"), ".rd-fill").writes.at(-1)?.ready, true);

	const heat = browser();
	const panel = snapshot([10, 20]);
	panel.stats.allDays = panel.stats.allDays?.slice(0, 2);
	panel.stats.yearDays = Array.from({ length: 365 }, (_, index) => ({
		date: new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10),
		total: index === 0 ? 5 : 0, cost: 0, messages: 0,
	}));
	await heat.reply(panel);
	heat.choose("chartType", "heatmap");
	assert.equal(heat.element("heatmap-wrap").querySelectorAll(".hm-sq").filter((square) => !square.classList.contains("empty")).length, 2);

	const fallback = browser();
	const fallbackPanel = snapshot([10, 20]);
	fallbackPanel.stats.allDays = [];
	await fallback.reply(fallbackPanel);
	fallback.choose("chartType", "heatmap");
	assert.equal(fallback.element("heatmap-wrap").querySelectorAll(".hm-sq").filter((square) => !square.classList.contains("empty")).length, 2);
});

test("cache hit includes cacheWrite and token mix does not double-count reasoning", async () => {
	assert.equal(Math.round(cacheHitRate({ input: 100, cacheRead: 850, cacheWrite: 50, output: 400, reasoning: 100 })), 85);
	const mix = mixBreakdown({ input: 100, output: 400, cacheRead: 850, cacheWrite: 50, reasoning: 100 });
	assert.deepEqual(mix.map((item) => item.key), ["cacheRead", "input", "output", "cacheWrite"]);
	assert.equal(Math.round(mix.reduce((sum, item) => sum + item.pct, 0)), 100);
	const ui = browser();
	const panel = snapshot([1000]);
	Object.assign(panel.stats.periods.allTime, { input: 100, cacheRead: 850, cacheWrite: 50, output: 1000, reasoning: 100 });
	await ui.reply(panel);
	ui.element("export-card").click();
	assert.ok(ui.cardText.some((text) => text.includes("85% cached")), ui.cardText.join(" | "));
});

test("compactTokens carries rounding across every scale boundary", () => {
	assert.equal(compactTokens(999_949), "999.9k");
	assert.equal(compactTokens(999_950), "1M");
	assert.equal(compactTokens(999_999), "1M");
	assert.equal(compactTokens(999_999_499), "1B");
	assert.equal(compactTokens(999_999_500), "1B");
	assert.equal(compactTokens(999_999_999), "1B");
	assert.equal(compactTokens(999_999_999_499), "1T");
	assert.equal(compactTokens(999_999_999_999), "1T");
	assert.equal(compactTokens(999_999_999_999_999), "999,999,999,999,999");
	assert.equal(compactTokens(-999_950), "-1M");
});

test("period and segment inks stay attached when containers are rebuilt", async () => {
	const ui = browser(); await ui.reply(snapshot()); ui.frames();
	const periods = ui.element("periods");
	const initialInk = periods.querySelector(":scope > .slide-ink");
	assert.ok(initialInk);
	assert.equal(initialInk.parentElement, periods);
	assert.notEqual(initialInk.style.opacity, "0");
	periods.replaceChildren(...periods.children.filter((childNode) => childNode !== initialInk));
	assert.equal(initialInk.parentElement, null);
	ui.element("reload").click(); await ui.reply(snapshot());
	const nextInk = periods.querySelector(":scope > .slide-ink");
	assert.ok(nextInk);
	assert.notEqual(nextInk, initialInk);
	assert.equal(nextInk.parentElement, periods);
	assert.equal(periods.querySelectorAll(":scope > .slide-ink").length, 1);
	ui.element("nav-next").click();
	for (const id of ["session-periods", "session-counts"]) {
		const box = ui.element(id);
		const ink = box.querySelector(":scope > .slide-ink");
		assert.ok(ink, `${id} has a live ink`);
		assert.equal(ink.parentElement, box);
	}
});

test("shared presence chrome updates on every state load regardless of active page", async () => {
	const ui = browser(); await ui.reply(snapshot());
	assert.equal(ui.element("presence-pill").className, "pill off");
	assert.equal(ui.element("presence-text").textContent, "presence off");
	assert.equal(ui.element("presence-error").textContent, "");
	assert.equal(ui.element("reconnect").style.visibility, "hidden");

	const connected = snapshot();
	connected.presence = { ...connected.presence, status: "connected", error: "boom", local: true };
	ui.element("reload").click(); await ui.reply(connected);
	assert.equal(ui.element("presence-pill").className, "pill connected");
	assert.equal(ui.element("presence-pill").title, "boom");
	assert.equal(ui.element("presence-text").textContent, "presence connected");
	assert.equal(ui.element("presence-error").textContent, "boom");
	assert.equal(ui.element("reconnect").style.visibility, "");

	const remote = snapshot();
	remote.presence = { ...remote.presence, status: "connected", local: false };
	ui.element("reload").click(); await ui.reply(remote);
	assert.equal(ui.element("reconnect").style.visibility, "hidden");

	ui.element("nav-next").click();
	const off = snapshot();
	off.presence = { ...off.presence, status: "off", error: undefined };
	ui.element("reload").click(); await ui.reply(off);
	assert.equal(ui.element("presence-pill").className, "pill off");
	assert.equal(ui.element("presence-text").textContent, "presence off");
	assert.equal(ui.element("presence-error").textContent, "");
	assert.equal(ui.element("reconnect").style.visibility, "hidden");

	ui.element("nav-next").click();
	assert.equal(ui.element("presence-pill").className, "pill off");
	assert.equal(ui.element("reconnect").style.visibility, "hidden");
});

test("page visibility stays painted through the slide and settles after transition", async () => {
	const ui = browser(); await ui.reply(snapshot()); ui.frames();
	const [usage, sessions, presence] = [ui.element("page-usage"), ui.element("page-sessions"), ui.element("page-presence")];
	assert.equal(usage.style.contentVisibility, "visible");
	assert.equal(sessions.style.contentVisibility, "hidden");
	assert.equal(presence.style.contentVisibility, "hidden");
	ui.element("nav-next").click();
	assert.equal(usage.style.contentVisibility, "visible");
	assert.equal(sessions.style.contentVisibility, "visible");
	assert.equal(presence.style.contentVisibility, "visible");
	assert.equal(ui.timers.size, 1);
	ui.element("pages").emit("transitionend", { target: ui.element("pages") });
	assert.equal(ui.timers.size, 0);
	assert.equal(usage.style.contentVisibility, "hidden");
	assert.equal(sessions.style.contentVisibility, "visible");
	assert.equal(presence.style.contentVisibility, "hidden");
	ui.element("nav-next").click();
	assert.equal(sessions.style.contentVisibility, "visible");
	assert.equal(presence.style.contentVisibility, "visible");
	assert.equal(ui.timers.size, 1);
	const callbacks = [...ui.timers.values()];
	ui.timers.clear();
	for (const callback of callbacks) callback();
	assert.equal(usage.style.contentVisibility, "hidden");
	assert.equal(sessions.style.contentVisibility, "hidden");
	assert.equal(presence.style.contentVisibility, "visible");

	const reduced = browser(true); await reduced.reply(snapshot());
	reduced.element("nav-next").click();
	assert.equal(reduced.timers.size, 0);
	assert.equal(reduced.element("page-usage").style.contentVisibility, "hidden");
	assert.equal(reduced.element("page-sessions").style.contentVisibility, "visible");
});

test("style flushes commit before transitions and replay delayed animations", async () => {
	const ui = browser(); await ui.reply(snapshot());
	assert.ok(ui.element("mix-bar").reflows > 0);
	assert.ok(ui.element("chart").reflows > 0);
	ui.choose("chartType", "heatmap");
	const heat = ui.element("heatmap-wrap");
	const firstHeat = heat.reflows;
	assert.ok(firstHeat > 0);
	ui.period("week");
	assert.ok(heat.reflows > firstHeat);
	ui.choose("chartType", "rhythm");
	assert.ok(ui.element("rhythm-wrap").reflows > 0);

	ui.element("nav-next").click(); ui.element("nav-next").click();
	const first = snapshot(); first.config.details = "first preview";
	ui.element("reload").click(); await ui.reply(first);
	const details = ui.element("preview-details");
	const firstFlash = details.reflows;
	assert.ok(firstFlash > 0);
	const second = snapshot(); second.config.details = "second preview";
	ui.element("reload").click(); await ui.reply(second);
	assert.ok(details.reflows > firstFlash);
});

test("duplicate session ids render independently and expand separately", async () => {
	const ui = browser(); const panel = snapshot(); const now = Date.now();
	const duplicate = (total: number): SessionSummary => ({
		id: "dup", project: "/p/same", label: "same",
		startedAt: now - 1000, endedAt: now,
		totals: { ...emptyTotals(), input: total, total, cost: 0, messages: 1 },
		models: { m: { total, cost: 0, messages: 1 } }, tools: {}, userMessages: 1, assistantMs: 1,
		longestRun: 1, peakContext: 0, compactions: 0, assistantOutput: true, stops: {}, activeDays: 1,
	});
	panel.sessions = buildSessionReview([duplicate(10), duplicate(20)], new Date(now));
	await ui.reply(panel);
	const list = ui.element("session-list");
	assert.equal(list.querySelectorAll(".session-entry").length, 2);
	assert.equal(ui.element("session-list-count").textContent, "2 of 2 sessions");
	const firstEntry = at(list, 1), secondEntry = at(list, 2);
	const firstRow = child(firstEntry, ".session-row"), secondRow = child(secondEntry, ".session-row");
	const firstDetail = child(firstEntry, ".session-detail"), secondDetail = child(secondEntry, ".session-detail");
	firstRow.click();
	assert.equal(firstRow.getAttribute("aria-expanded"), "true");
	assert.equal(firstDetail.hidden, false);
	assert.equal(secondDetail.hidden, true);
	assert.match(firstDetail.textContent, /10\s*tokens/);
	secondRow.click();
	assert.equal(firstRow.getAttribute("aria-expanded"), "false");
	assert.equal(firstDetail.hidden, true);
	assert.equal(secondRow.getAttribute("aria-expanded"), "true");
	assert.equal(secondDetail.hidden, false);
	assert.match(secondDetail.textContent, /20\s*tokens/);
});

test("presence page saves the session switch interval as a numeric leaf patch", async () => {
	const ui = browser();
	const panel = snapshot();
	panel.config.sessionSwitchIntervalSec = 15;
	await ui.reply(panel);
	const field = ui.element("sessionSwitchIntervalSec");
	assert.equal(field.value, "15");
	field.value = "42"; field.emit("input");
	ui.element("save").click();
	assert.deepEqual(ui.requests.at(-1)?.body, { patch: { presence: { sessionSwitchIntervalSec: 42 } } });
	await ui.reply({ ok: true });
	await ui.reply(snapshot());
});

test("presence application id validation drives callout and trims saved values", async () => {
	const ui = browser(); await ui.reply(snapshot());
	assert.equal(ui.element("client-callout").textContent, "presence stays off until you add a Discord application id.");
	assert.equal(ui.element("clientId").getAttribute("aria-invalid"), "true");
	const clientId = ui.element("clientId");
	clientId.value = "abc"; clientId.emit("input");
	assert.equal(ui.element("client-callout").textContent, "Discord application id must be 15–25 digits; presence stays off.");
	assert.equal(clientId.getAttribute("aria-invalid"), "true");
	clientId.value = " 123456789012345678 "; clientId.emit("input");
	assert.equal(ui.element("client-callout").textContent, "");
	assert.equal(clientId.getAttribute("aria-invalid"), "false");
	const interval = ui.element("updateIntervalSec");
	interval.value = ""; interval.emit("input");
	const port = ui.element("widget-port");
	port.value = ""; port.emit("input");
	ui.element("save").click();
	assert.deepEqual(ui.requests.at(-1)?.body, {
		patch: { presence: { clientId: "123456789012345678", updateIntervalSec: null }, widget: { port: null } },
	});
	await ui.reply({ ok: true });
	await ui.reply(snapshot());
});

test("usage elapsed time advances on the page tick without a state reload", async () => {
	const realNow = Date.now;
	let now = 1_700_000_000_000;
	Date.now = () => now;
	try {
		const ui = browser();
		const panel = snapshot();
		panel.meta.startedAt = now - 5000;
		await ui.reply(panel);
		const elapsedValue = () => {
			const pair = ui.element("session").children.find((row) => row.querySelector("dt")?.textContent === "elapsed");
			assert.ok(pair);
			return child(pair, "dd").textContent;
		};
		assert.equal(elapsedValue(), "5s");
		const requests = ui.requests.length;
		now += 3000;
		ui.intervals[1]?.();
		assert.equal(elapsedValue(), "8s");
		assert.equal(ui.requests.length, requests);
	} finally {
		Date.now = realNow;
	}
});

test("bearer token survives page hash rewrites and reloads via sessionStorage", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	assert.equal(ui.sessionStorage.getItem("flex.token"), "test");
	ui.element("nav-next").click();
	assert.equal(ui.location.hash, "#sessions");
	assert.equal(ui.sessionStorage.getItem("flex.token"), "test");
	assert.equal(ui.replaced.at(-1), "/#sessions");
	const reloaded = browser(false, { storage: ui.sessionValues, hash: ui.location.hash });
	await reloaded.reply(snapshot());
	const initial = reloaded.requests[0];
	assert.ok(initial);
	assert.equal(initial.path, "/api/state");
	assert.equal(initial.headers.Authorization, "Bearer test");
	assert.equal(reloaded.location.hash, "#sessions");
	assert.equal(reloaded.replaced.length, 0);
});

test("token mix never caches a zero hidden width and remeasures on visibility or activation", async () => {
	const ui = browser();
	const panel = snapshot([1000]);
	Object.assign(panel.stats.periods.allTime, { input: 100, cacheRead: 850, cacheWrite: 50, output: 1000, reasoning: 100 });
	await ui.reply(panel);
	const bar = ui.element("mix-bar");
	const outputSegment = at(bar, 2);
	const initial = outputSegment.style.transform;
	assert.match(initial ?? "", /scaleX\(0\.49500\)/);
	ui.element("nav-next").click();
	assert.equal(ui.element("page-usage").inert, true);
	bar.clientWidth = 0;
	ui.window.emit("resize");
	ui.frames();
	assert.equal(outputSegment.style.transform, initial);
	bar.clientWidth = 800;
	ui.element("nav-prev").click();
	assert.equal(ui.element("page-usage").inert, false);
	assert.match(outputSegment.style.transform ?? "", /scaleX\(0\.49625\)/);
	ui.document.hidden = true;
	bar.clientWidth = 0;
	ui.window.emit("resize");
	ui.frames();
	assert.match(outputSegment.style.transform ?? "", /scaleX\(0\.49625\)/);
	bar.clientWidth = 700;
	ui.document.hidden = false;
	ui.document.emit("visibilitychange");
	assert.match(outputSegment.style.transform ?? "", /scaleX\(0\.49571\)/);
});

test("card modal saves and restores focus, inerts the background, and traps tab and escape", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const opener = ui.element("export-card");
	opener.focus();
	opener.click();
	const modal = ui.element("card-modal");
	const modalNode = child(modal, ".modal");
	assert.equal(modal.hidden, false);
	assert.equal(ui.document.activeElement, ui.element("card-close"));
	assert.equal(ui.document.querySelector(".app")?.inert, true);
	assert.equal(ui.element("savebar").inert, true);
	assert.equal(modalNode.getAttribute("tabindex"), "-1");
	let prevented = 0;
	const press = (fields: EventFields) => ui.document.emit("keydown", { preventDefault: () => { prevented++; }, ...fields });
	press({ key: "Tab" });
	assert.equal(ui.document.activeElement, ui.element("card-copy"));
	press({ key: "Tab" });
	assert.equal(ui.document.activeElement, ui.element("card-download"));
	press({ key: "Tab" });
	assert.equal(ui.document.activeElement, ui.element("card-close"));
	press({ key: "Tab", shiftKey: true });
	assert.equal(ui.document.activeElement, ui.element("card-download"));
	assert.equal(prevented, 4);
	press({ key: "Escape" });
	assert.equal(modal.hidden, true);
	assert.equal(ui.document.querySelector(".app")?.inert, false);
	assert.equal(ui.element("savebar").inert, false);
	assert.equal(ui.document.activeElement, opener);
	opener.click();
	assert.equal(ui.document.activeElement, ui.element("card-close"));
	assert.equal(ui.element("savebar").inert, true);
	ui.element("card-close").click();
	assert.equal(modal.hidden, true);
	assert.equal(ui.document.activeElement, opener);
});

test("page tabs expose aria-current instead of aria-selected", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const tabs = [0, 1, 2].map((index) => ui.document.querySelector(`[data-page-tab="${index}"]`));
	for (const tab of tabs) {
		assert.ok(tab);
		assert.equal(tab.getAttribute("aria-selected") ?? null, null);
	}
	const [tab0, tab1, tab2] = tabs;
	assert.ok(tab0 && tab1 && tab2);
	assert.equal(tab0.getAttribute("aria-current"), "page");
	assert.notEqual(tab1.getAttribute("aria-current"), "page");
	assert.notEqual(tab2.getAttribute("aria-current"), "page");
	tab2.click();
	assert.equal(tab2.getAttribute("aria-current"), "page");
	assert.notEqual(tab0.getAttribute("aria-current"), "page");
	for (const tab of tabs) {
		assert.ok(tab);
		assert.equal(tab.getAttribute("aria-selected") ?? null, null);
	}
});

test("today chart cache refreshes its current-hour highlight across hour rollover", async () => {
	const ui = browser();
	const panel = snapshot([100]);
	panel.stats.todayHours = Array.from({ length: 24 }, (_, hour) => ({ hour, total: hour === 2 ? 10 : hour === 3 ? 20 : 0, cost: 0, messages: 0 }));
	const originalGetHours = Date.prototype.getHours;
	let hour = 2;
	Date.prototype.getHours = function () { return hour; };
	try {
		await ui.reply(panel);
		ui.period("today");
		const chart = ui.element("chart");
		assert.equal(at(chart, 2).classList.contains("today"), true);
		assert.equal(at(chart, 3).classList.contains("today"), false);
		hour = 3;
		ui.element("reload").click();
		await ui.reply(JSON.parse(JSON.stringify(panel)) as PanelState);
		assert.equal(at(chart, 2).classList.contains("today"), false);
		assert.equal(at(chart, 3).classList.contains("today"), true);
	} finally {
		Date.prototype.getHours = originalGetHours;
	}
});
