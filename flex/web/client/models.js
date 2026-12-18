// @ts-check
/// <reference path="./client.d.ts" />
/** @import { BreakdownRow } from './client.d.ts' */
/** @typedef {{ label: string; className: string; text: (item: BreakdownRow, total: number) => string }} BreakdownColumn */

/** @type {BreakdownColumn[]} */
const breakdownColumns = [
	{ label: "share", className: "n pct", text: (item, total) => `${Math.round((item.total / total) * 100)}%` },
	{ label: "sessions", className: "n pct", text: (item) => full("sessions" in item ? item.sessions : 0) },
	{ label: "turns", className: "n pct", text: (item) => full(item.messages) },
	{ label: "tokens", className: "n", text: (item) => compact(item.total) },
	{ label: "cost", className: "n", text: (item) => cost(item.cost) },
];
/** @type {{ row: HTMLTableRowElement; name: HTMLElement; fill: HTMLElement; cells: { cell: HTMLTableCellElement; column: BreakdownColumn }[] }[]} */
let modelEntries = [];

export const renderModels = (animate = false) => {
	const stats = state?.stats;
	if (!stats) return;
	const isProjects = breakdownView === "projects";
	const singular = isProjects ? "project" : "model";
	const list = isProjects
		? (stats.projectsByPeriod?.[activePeriod] || stats.projects)
		: (stats.modelsByPeriod?.[activePeriod] || stats.models);
	const periodNote = RANGE_META[activePeriod].margin;
	const columns = breakdownColumns.filter((column) => isProjects || column.label !== "sessions");
	$("breakdown-margin-note").textContent = breakdownView;
	$("breakdown-count").textContent = list.length
		? `${full(list.length)} ${list.length === 1 ? singular : breakdownView} · ${periodNote}`
		: periodNote;
	const header = el("tr");
	header.append(el("th", "", singular), ...columns.map((column) => el("th", "n", column.label)));
	$("models-head").replaceChildren(header);

	const body = $("models");
	const table = body.closest("table");
	if (!table) return;
	if (body.dataset.view !== breakdownView || body.querySelector("[data-empty]")) {
		body.replaceChildren();
		modelEntries = [];
		body.dataset.view = breakdownView;
	}
	const visible = list.slice(0, showAllModels ? list.length : 10);
	for (const entry of modelEntries.splice(visible.length)) entry.row.remove();
	const entering = visible.length > modelEntries.length;
	const shouldAnimate = animate && !reducedMotion.matches;
	table.classList.toggle("ready", shouldAnimate);
	const maxTokens = Math.max(1, ...list.map((item) => item.total));
	const totalTokens = Math.max(1, stats.periods[activePeriod].total || list.reduce((sum, item) => sum + item.total, 0));

	const targets = visible.map((item, index) => {
		let entry = modelEntries[index];
		if (!entry) {
			const row = el("tr");
			row.dataset.row = "1";
			const name = el("div", "model-name");
			const fill = el("span", "model-fill");
			const meter = el("div", "model-meter");
			const nameCell = el("td", "model");
			meter.append(fill);
			nameCell.append(name, meter);
			const cells = columns.map((column) => ({ cell: el("td", column.className), column }));
			row.append(nameCell, ...cells.map(({ cell }) => cell));
			fill.style.transform = "scaleX(0)";
			body.append(row);
			entry = { row, name, fill, cells };
			modelEntries.push(entry);
		}
		entry.name.textContent = "project" in item ? item.project : item.model;
		for (const { cell, column } of entry.cells) {
			cell.textContent = column.text(item, totalTokens);
			if (column.label === "tokens") cell.title = `${full(item.total)} tokens`;
		}
		return { fill: entry.fill, ratio: Math.max(0.02, item.total / maxTokens) };
	});
	if (shouldAnimate && entering) void body.offsetWidth;
	for (const { fill, ratio } of targets) fill.style.transform = `scaleX(${ratio.toFixed(5)})`;
	if (!shouldAnimate) {
		void body.offsetWidth;
		table.classList.add("ready");
	}

	if (!list.length) {
		const row = el("tr");
		row.dataset.empty = "1";
		const cell = el("td", "more", `no ${breakdownView} in ${periodNote}`);
		cell.colSpan = columns.length + 1;
		row.append(cell);
		body.replaceChildren(row);
	}
	$("models-toggle").hidden = list.length <= 10;
	$("models-toggle").textContent = showAllModels ? "show top 10" : `show all ${list.length} ${breakdownView}`;
	$("models-more").textContent = "";
};

export const renderSource = () => {
	const source = state?.meta?.source || "latest";
	for (const radio of sourceRadios) radio.checked = source === radio.value;
	const count = state?.meta?.processes ?? 1;
	$("proc-count").textContent = `${count} pi ${count === 1 ? "process" : "processes"}`;
	const reconnectable = state?.meta?.isLocal !== false && state?.presence?.status !== "off";
	$("reconnect").style.visibility = reconnectable ? "" : "hidden";
};

export const renderSession = () => {
	const meta = state?.meta;
	if (!meta) return;
	const ctx = meta.contextPercent;
	const ctxTone = ctx != null && ctx >= 80 ? "warn" : ctx != null && ctx >= 65 ? "accent" : "";
	/** @type {[string, string, string][]} */
	const pairs = [
		["model", meta.model || "—", ""],
		["provider", meta.provider || "—", ""],
		["project", meta.project || "—", ""],
		["branch", meta.branch || "—", meta.branch ? "accent" : ""],
		["thinking", meta.thinking || "off", ""],
		["context", ctx != null ? `${ctx}%` : "—", ctxTone],
		["session tokens", meta.sessionTokens ? grouped(meta.sessionTokens) : "—", ""],
		["session cost", meta.sessionCost ? cost(meta.sessionCost) : "—", ""],
		["elapsed", meta.startedAt ? duration(meta.startedAt) : "—", ""],
		["activity", meta.streaming ? "streaming" : "idle", meta.streaming ? "ok" : ""],
	];
	const box = $("session");
	box.textContent = "";
	for (const [key, value, tone] of pairs) {
		const pair = el("div", "pair");
		const dd = el("dd");
		if (tone) dd.dataset.tone = tone;
		if (key === "context" && ctx != null) {
			const meter = el("span", "ctx-meter");
			const fill = el("span", "ctx-fill");
			fill.style.width = `${Math.min(100, Math.max(0, ctx))}%`;
			if (tone) fill.dataset.tone = tone;
			meter.append(fill);
			dd.append(meter);
		}
		dd.append(el("span", "", value));
		pair.append(el("dt", "", key), dd);
		box.append(pair);
	}

	const windows = meta.windows || [];
	const wrap = $("windows-wrap");
	const tbody = $("windows");
	if (windows.length > 1) {
		wrap.hidden = false;
		tbody.textContent = "";
		for (const win of windows) {
			const tr = el("tr", win.selected ? "selected" : "");
			tr.append(el("td", "win-proj", win.project || "—"));
			tr.append(el("td", "", win.branch || "—"));
			tr.append(el("td", "", win.model || "—"));
			tr.append(el("td", "n", win.contextPercent != null ? `${win.contextPercent}%` : "—"));
			tr.append(el("td", "n", compact(win.sessionTokens || 0)));
			tr.append(el("td", "n", win.streaming ? "streaming" : win.selected ? "selected" : "idle"));
			tbody.append(tr);
		}
	} else {
		wrap.hidden = true;
		tbody.textContent = "";
	}
};
