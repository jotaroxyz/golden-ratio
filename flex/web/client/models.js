// @ts-check
/** @import { BreakdownColumn, FlexEnv, PanelModelRow, PanelProjectRow, Store, Ui } from "./client.js" */
import { compact, cost, duration, full, grouped } from "./format.js";
import { rangeMeta } from "./metrics.js";

/** @typedef {{ row: HTMLTableRowElement; name: HTMLElement; fill: HTMLElement; cells: { cell: HTMLTableCellElement; column: BreakdownColumn }[] }} ModelEntry */

/** @param {{ env: FlexEnv; store: Store; ui: Ui }} ctx */
export function createModels(ctx) {
	const { store, ui } = ctx;
	const { $, el, reducedMotion, sourceRadios, breakdownColumns, meterCell, emptyRow, headerRow, flush } = ui;

	let modelEntries = /** @type {ModelEntry[]} */ ([]);
	const renderModels = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;

		const isProjects = store.breakdownView === "projects";
		const singular = isProjects ? "project" : "model";
		/** @type {(PanelProjectRow | PanelModelRow)[]} */
		const list = isProjects ? (stats.projectsByPeriod?.[store.activePeriod] || stats.projects || []) : (stats.modelsByPeriod?.[store.activePeriod] || stats.models || []);
		const periodNote = rangeMeta(store.activePeriod).margin;
		const columns = breakdownColumns.filter((column) => column.label !== "tools" && (isProjects || column.label !== "sessions"));
		$("breakdown-margin-note").textContent = store.breakdownView;
		$("breakdown-count").textContent = list.length ? `${full(list.length)} ${list.length === 1 ? singular : store.breakdownView} · ${periodNote}` : periodNote;
		$("models-head").replaceChildren(headerRow([{ label: singular, className: "" }, ...columns.map((column) => ({ label: column.label, className: "n" }))]));
		const body = $("models");
		const table = body.closest("table");
		if (!table) return;
		if (body.dataset.view !== store.breakdownView || body.querySelector("[data-empty]")) {
			body.replaceChildren();
			modelEntries = [];
			body.dataset.view = store.breakdownView;
		}
		const visible = list.slice(0, store.showAllModels ? list.length : 10);
		for (const entry of modelEntries.splice(visible.length)) entry.row.remove();
		const entering = visible.length > modelEntries.length;

		const shouldAnimate = animate && !reducedMotion.matches;
		table.classList.toggle("ready", shouldAnimate);
		const maxTokens = Math.max(1, ...list.map((item) => item.total));
		const totalTokens = Math.max(1, stats.periods[store.activePeriod].total || list.reduce((sum, item) => sum + item.total, 0));

		const targets = visible.map((item, index) => {
			let entry = modelEntries[index];
			if (!entry) {
				const row = el("tr");
				row.dataset.row = "1";
				const { cell: nameCell, name, fill } = meterCell();
				const cells = columns.map((column) => ({ cell: el("td", column.className), column }));
				row.append(nameCell, ...cells.map(({ cell }) => cell));
				body.append(row);
				modelEntries.push(entry = { row, name, fill, cells });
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
		if (!shouldAnimate) flush(table, "ready");
		if (!list.length) body.replaceChildren(emptyRow(`no ${store.breakdownView} in ${periodNote}`, columns.length + 1));
		Object.assign($("models-toggle"), { hidden: list.length <= 10, textContent: store.showAllModels ? "show top 10" : `show all ${list.length} ${store.breakdownView}` });
	};

	const renderSource = () => {
		const [source, count] = [store.panel?.meta?.source || "latest", store.panel?.meta?.processes ?? 1];
		for (const radio of sourceRadios) radio.checked = source === radio.value;
		$("proc-count").textContent = `${count} pi ${count === 1 ? "process" : "processes"}`;
		const reconnectable = store.panel?.meta?.isLocal !== false && store.panel?.presence?.status !== "off";
		$("reconnect").style.visibility = reconnectable ? "" : "hidden";
	};

	const renderSession = () => {
		const meta = store.panel?.meta;
		if (!meta) return;

		const ctxPercent = meta.contextPercent;
		const ctxTone = ctxPercent != null && ctxPercent >= 80 ? "warn" : ctxPercent != null && ctxPercent >= 65 ? "accent" : "";
		/** @type {[string, string, string][]} */
		const pairs = [
			["model", meta.model || "—", ""], ["provider", meta.provider || "—", ""],
			["project", meta.project || "—", ""], ["branch", meta.branch || "—", meta.branch ? "accent" : ""],
			["thinking", meta.thinking || "off", ""], ["context", ctxPercent != null ? `${ctxPercent}%` : "—", ctxTone],
			["session tokens", meta.sessionTokens ? grouped(meta.sessionTokens) : "—", ""], ["session cost", meta.sessionCost ? cost(meta.sessionCost) : "—", ""],
			["elapsed", meta.startedAt ? duration(meta.startedAt) : "—", ""], ["activity", meta.streaming ? "streaming" : "idle", meta.streaming ? "ok" : ""],
		];
		const box = $("session");
		box.replaceChildren();
		for (const [key, value, tone] of pairs) {
			const [pair, dd] = [el("div", "pair"), el("dd")];
			if (tone) dd.dataset.tone = tone;
			if (key === "context" && ctxPercent != null) {
				const [meter, fill] = [el("span", "ctx-meter"), el("span", "ctx-fill")];
				fill.style.width = `${Math.min(100, Math.max(0, ctxPercent))}%`;
				if (tone) fill.dataset.tone = tone;
				meter.append(fill);
				dd.append(meter);
			}
			dd.append(el("span", "", value));
			pair.append(el("dt", "", key), dd);
			box.append(pair);
		}
		const [windows, wrap, tbody] = [meta.windows || [], $("windows-wrap"), $("windows")];
		tbody.replaceChildren();
		wrap.hidden = windows.length <= 1;
		if (windows.length <= 1) return;
		for (const win of windows) {
			const tr = el("tr", win.selected ? "selected" : "");
			tr.append(el("td", "win-proj", win.project || "—"), el("td", "", win.branch || "—"), el("td", "", win.model || "—"),
				el("td", "n", win.contextPercent != null ? `${win.contextPercent}%` : "—"), el("td", "n", compact(win.sessionTokens || 0)),
				el("td", "n", win.streaming ? "streaming" : win.selected ? "selected" : "idle"));
			tbody.append(tr);
		}
	};

	return { renderModels, renderSource, renderSession };
}
