import assert from "node:assert/strict";
import { test } from "node:test";
import { accessibleBrowser as browser, child, press, snapshot, styles, type Element } from "../../tests/flex-dom.ts";

test("chart readout is a polite live region and chart containers expose group semantics", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const readout = ui.element("chart-readout");
	assert.equal(readout.getAttribute("aria-live"), "polite");
	assert.equal(readout.getAttribute("aria-atomic"), "true");
	assert.equal(ui.element("chart").getAttribute("role"), "group");
	assert.equal(ui.element("chart-wrap").getAttribute("role"), "group");
	assert.equal(ui.element("heatmap-wrap").getAttribute("role"), "group");
	assert.equal(ui.element("rhythm-wrap").getAttribute("role"), "group");
	assert.match(styles, /\.chart-bars \.bar:focus-visible/);
	assert.match(styles, /\.svg-hit:focus-visible/);
	assert.match(styles, /\.hm-sq:not\(\.empty\):focus-visible/);
	assert.match(styles, /\.rh-bar:focus-visible/);
	assert.match(styles, /\.rd-row:focus-visible/);
	assert.doesNotMatch(styles, /outline\s*:\s*(none|0)\b/);
});

test("bar days use roving tabindex with matching labels, readout focus/blur, keyboard navigation, and refresh cleanly", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	const chart = ui.element("chart");
	const bars = chart.querySelectorAll(".bar");
	assert.equal(bars.length, 3);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.equal(bars.filter((bar) => bar.getAttribute("tabindex") === "0").length, 1);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("aria-hidden")), [null, null, null]);
	for (const bar of bars) assert.equal(bar.getAttribute("role"), "img");
	const [first, middle, last] = bars;
	assert.ok(first && middle && last);
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 0 tokens · $0");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 200 tokens · $2.00");
	first.focus();
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "ArrowRight");
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 tokens · $1.00 · 1 turn");
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["-1", "0", "-1"]);
	press(middle, "End");
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowLeft");
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 50 tokens · $0.50");
	assert.deepEqual(bars.map((bar) => bar.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.focus();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 50 tokens · $0.50 · 1 turn");
});

test("cumulative points use roving tabindex, per-point labels, focus/blur, and arrow/home/end navigation", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "cumulative");
	const hits = ui.element("chart").querySelectorAll(".svg-hit");
	assert.equal(hits.length, 3);
	for (const hit of hits) {
		assert.equal(hit.getAttribute("role"), "img");
		assert.notEqual(hit.getAttribute("tabindex"), undefined);
	}
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.deepEqual(hits.map((hit) => hit.getAttribute("aria-label")), [
		"2026-01-01 · 0 cumulative (+0)",
		"2026-01-02 · 100 cumulative (+100)",
		"2026-01-03 · 300 cumulative (+200)",
	]);
	const [first, middle, last] = hits;
	assert.ok(first && middle && last);
	middle.focus();
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 cumulative (+100)");
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["-1", "0", "-1"]);
	middle.emit("keydown", { key: "ArrowRight", target: middle, preventDefault() {} });
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 300 cumulative (+200)");
	last.emit("keydown", { key: "Home", target: last, preventDefault() {} });
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 cumulative (+0)");
	assert.deepEqual(hits.map((hit) => hit.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.emit("keydown", { key: "End", target: first, preventDefault() {} });
	assert.equal(ui.document.activeElement, last);
	last.emit("keydown", { key: "ArrowLeft", target: last, preventDefault() {} });
	assert.equal(ui.document.activeElement, middle);
	middle.emit("keydown", { key: "ArrowLeft", target: middle, preventDefault() {} });
	assert.equal(ui.document.activeElement, first);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 300 cumulative (+200)");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 50 cumulative (+50)");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 150 cumulative (+100)");
});

test("heatmap days use roving tabindex and keyboard navigation while empty filler cells stay hidden and unlisted", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "heatmap");
	const wrap = ui.element("heatmap-wrap");
	const squares = wrap.querySelectorAll(".hm-sq");
	const empties = squares.filter((square) => square.classList.contains("empty"));
	const days = squares.filter((square) => !square.classList.contains("empty"));
	assert.equal(days.length, 3);
	assert.ok(empties.length > 0);
	for (const empty of empties) {
		assert.equal(empty.getAttribute("aria-hidden"), "true");
		assert.equal(empty.getAttribute("tabindex"), null);
		assert.equal(empty.getAttribute("role"), null);
	}
	for (const day of days) {
		assert.equal(day.getAttribute("role"), "img");
		assert.equal(day.getAttribute("aria-hidden"), null);
	}
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["-1", "-1", "0"]);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	const [first, middle, last] = days;
	assert.ok(first && middle && last);
	assert.equal(first.getAttribute("aria-label"), "2026-01-01 · 0 tokens · $0 · 0 messages");
	assert.equal(last.getAttribute("aria-label"), "2026-01-03 · 200 tokens · $2.00 · 1 message");
	first.focus();
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "ArrowDown");
	assert.equal(ui.document.activeElement, middle);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-02 · 100 tokens · $1.00 · 1 turn");
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["-1", "0", "-1"]);
	press(middle, "ArrowDown");
	assert.equal(ui.document.activeElement, last);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	press(last, "ArrowUp");
	assert.equal(ui.document.activeElement, middle);
	press(middle, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-01 · 0 tokens · $0");
	press(first, "End");
	assert.equal(ui.document.activeElement, last);
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["0", "-1", "-1"]);
	first.blur();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 200 tokens · $2.00 · 1 turn");
	ui.element("reload").click();
	await ui.reply(snapshot([50, 0, 100]));
	assert.deepEqual(days.map((day) => day.getAttribute("aria-label")), [
		"2026-01-01 · 50 tokens · $0.50 · 1 message",
		"2026-01-02 · 0 tokens · $0 · 0 messages",
		"2026-01-03 · 100 tokens · $1.00 · 1 message",
	]);
	assert.deepEqual(days.map((day) => day.getAttribute("tabindex")), ["0", "-1", "-1"]);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	for (const empty of empties) assert.equal(empty.getAttribute("tabindex"), null);
});

test("heatmap arrow keys move across week columns and respect empty grid slots", async () => {
	const ui = browser();
	await ui.reply(snapshot(Array.from({ length: 10 }, (_, index) => index * 10)));
	ui.choose("chartType", "heatmap");
	const wrap = ui.element("heatmap-wrap");
	const squares = wrap.querySelectorAll(".hm-sq");
	const empties = squares.filter((square) => square.classList.contains("empty"));
	const days = squares.filter((square) => !square.classList.contains("empty"));
	assert.equal(days.length, 10);
	assert.ok(empties.length > 0);
	for (const empty of empties) assert.equal(empty.getAttribute("tabindex"), null);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
	const [first, second, third] = days;
	const last = days[9];
	assert.ok(first && second && third && last);
	last.focus();
	assert.equal(ui.element("chart-readout").textContent, "2026-01-10 · 90 tokens · $0.90 · 1 turn");
	press(last, "ArrowLeft");
	assert.equal(ui.document.activeElement, third);
	assert.equal(ui.element("chart-readout").textContent, "2026-01-03 · 20 tokens · $0.20 · 1 turn");
	press(third, "ArrowRight");
	assert.equal(ui.document.activeElement, last);
	press(last, "ArrowUp");
	assert.equal(ui.document.activeElement, days[8]);
	press(days[8] ?? first, "ArrowDown");
	assert.equal(ui.document.activeElement, last);
	press(last, "Home");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowUp");
	assert.equal(ui.document.activeElement, first);
	press(first, "ArrowDown");
	assert.equal(ui.document.activeElement, second);
	assert.equal(days.filter((day) => day.getAttribute("tabindex") === "0").length, 1);
});

test("rhythm bars and weekday rows use roving tabindex with keyboard navigation, labels, and in-place refresh", async () => {
	const ui = browser();
	await ui.reply(snapshot());
	ui.choose("chartType", "rhythm");
	const wrap = ui.element("rhythm-wrap");
	const bars = wrap.querySelectorAll(".rh-bar");
	const rows = wrap.querySelectorAll(".rd-row");
	assert.equal(bars.length, 24);
	assert.equal(rows.length, 7);
	const updated = snapshot();
	updated.stats.rhythm = { hours: Array.from({ length: 24 }, (_, h) => h === 3 ? 100 : 0), weekdays: [0, 200, 0, 0, 0, 0, 0] };
	ui.element("reload").click();
	await ui.reply(updated);
	for (const item of [...bars, ...rows]) {
		assert.equal(item.getAttribute("role"), "img");
		assert.ok(item.getAttribute("aria-label"));
		assert.ok(item.getAttribute("tabindex") === "0" || item.getAttribute("tabindex") === "-1");
	}
	const tabbable = (items: Element[]) => items.filter((item) => item.getAttribute("tabindex") === "0");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [3]);
	assert.deepEqual(tabbable(rows).map((row) => rows.indexOf(row)), [0]);
	const hour = bars[3];
	const row = rows[0];
	assert.ok(hour && row);
	assert.equal(hour.getAttribute("aria-label"), "03:00–03:59 · 100 tokens (100.0%)");
	assert.equal(row.getAttribute("aria-label"), "Mon · 200 tokens (100.0%)");
	hour.focus();
	assert.equal(ui.document.activeElement, hour);
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 100 tokens (100.0%)");
	press(hour, "ArrowRight");
	assert.equal(ui.document.activeElement, bars[4]);
	assert.equal(ui.element("chart-readout").textContent, "04:00–04:59 · 0 tokens (0.0%)");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [4]);
	const hour4 = bars[4];
	assert.ok(hour4);
	press(hour4, "End");
	assert.equal(ui.document.activeElement, bars[23]);
	assert.equal(ui.element("chart-readout").textContent, "23:00–23:59 · 0 tokens (0.0%)");
	const hour23 = bars[23];
	assert.ok(hour23);
	press(hour23, "Home");
	assert.equal(ui.document.activeElement, bars[0]);
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [0]);
	hour.focus();
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 100 tokens (100.0%)");
	hour.blur();
	assert.equal(ui.element("chart-readout").textContent, "peak 03:00 (100) · Mon (200)");
	row.focus();
	assert.equal(ui.element("chart-readout").textContent, "Mon · 200 tokens (100.0%)");
	press(row, "ArrowDown");
	assert.equal(ui.document.activeElement, rows[1]);
	assert.equal(ui.element("chart-readout").textContent, "Tue · 0 tokens (0.0%)");
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [1]);
	const tuesday = rows[1];
	assert.ok(tuesday);
	press(tuesday, "End");
	assert.equal(ui.document.activeElement, rows[6]);
	assert.equal(ui.element("chart-readout").textContent, "Sun · 0 tokens (0.0%)");
	const sunday = rows[6];
	assert.ok(sunday);
	press(sunday, "Home");
	assert.equal(ui.document.activeElement, rows[0]);
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [0]);
	row.blur();
	assert.equal(ui.element("chart-readout").textContent, "peak 03:00 (100) · Mon (200)");
	const refreshed = snapshot();
	refreshed.stats.rhythm = { hours: Array.from({ length: 24 }, (_, h) => h === 5 ? 50 : 0), weekdays: [80, 0, 0, 0, 0, 0, 0] };
	ui.element("reload").click();
	await ui.reply(refreshed);
	assert.equal(hour.getAttribute("aria-label"), "03:00–03:59 · 0 tokens (0.0%)");
	assert.equal(bars[5]?.getAttribute("aria-label"), "05:00–05:59 · 50 tokens (100.0%)");
	assert.equal(row.getAttribute("aria-label"), "Mon · 0 tokens (0.0%)");
	assert.equal(rows[6]?.getAttribute("aria-label"), "Sun · 80 tokens (100.0%)");
	assert.deepEqual(tabbable(bars).map((bar) => bars.indexOf(bar)), [5]);
	assert.deepEqual(tabbable(rows).map((item) => rows.indexOf(item)), [6]);
	hour.focus();
	assert.equal(ui.element("chart-readout").textContent, "03:00–03:59 · 0 tokens (0.0%)");
	assert.equal(child(wrap, ".rhythm-grid").parentElement, wrap);
});
