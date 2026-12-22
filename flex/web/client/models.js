// @ts-check
/** @import { BreakdownColumn, FlexEnv, PanelModelRow, PanelProjectRow, Store, Ui } from "./client.js" */
import { compact, cost, duration, full, grouped } from "./format.js";
import { rangeMeta } from "./metrics.js";

/** @typedef {{ row: HTMLTableRowElement; name: HTMLElement; fill: HTMLElement; cells: { cell: HTMLTableCellElement; column: BreakdownColumn; text?: string; title?: string }[]; nameText?: string; fillTransform?: string }} ModelEntry */
/** @typedef {{ row: HTMLTableRowElement; cells: HTMLTableCellElement[]; texts: string[] }} WindowEntry */
/** @typedef {{ key: string; dd: HTMLElement; value: HTMLElement; meter?: HTMLElement; fill?: HTMLElement; tone?: string; valueText?: string; meterShown?: boolean; fillWidth?: string; fillTone?: string }} SessionPair */

/** @param {{ env: FlexEnv; store: Store; ui: Ui }} ctx */
export function createModels(ctx) {
	const { env, store, ui } = ctx;
	const { $, el, reducedMotion, sourceRadios, breakdownColumns, meterCell, emptyRow, headerRow } = ui;

	let modelEntries = /** @type {ModelEntry[]} */ ([]);
	let headerKey = "";
	let emptyRowNode = /** @type {HTMLTableRowElement | null} */ (null);
	let tableReady = false;
	let modelFrame = 0;
	const renderModels = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;

		const isProjects = store.breakdownView === "projects";
		const singular = isProjects ? "project" : "model";
		/** @type {(PanelProjectRow | PanelModelRow)[]} */
		const list = isProjects ? (stats.projectsByPeriod?.[store.activePeriod] || stats.projects || []) : (stats.modelsByPeriod?.[store.activePeriod] || stats.models || []);
		const periodNote = rangeMeta(store.activePeriod).margin;
		const columns = breakdownColumns.filter((column) => column.label !== "tools" && (isProjects || column.label !== "sessions"));
		const frame = ++modelFrame;
		const marginNote = $("breakdown-margin-note");
		if (marginNote.textContent !== store.breakdownView) marginNote.textContent = store.breakdownView;
		const countText = list.length ? `${full(list.length)} ${list.length === 1 ? singular : store.breakdownView} · ${periodNote}` : periodNote;
		const countNode = $("breakdown-count");
		if (countNode.textContent !== countText) countNode.textContent = countText;
		if (headerKey !== store.breakdownView) {
			$("models-head").replaceChildren(headerRow([{ label: singular, className: "" }, ...columns.map((column) => ({ label: column.label, className: "n" }))]));
			headerKey = store.breakdownView;
		}
		const body = $("models");
		const table = body.closest("table");
		if (!table) return;
		if (body.dataset.view !== store.breakdownView) {
			for (const entry of modelEntries) entry.row.remove();
			modelEntries = [];
			body.dataset.view = store.breakdownView;
		}
		const toggle = $("models-toggle");
		const toggleText = store.showAllModels ? "show top 10" : `show all ${list.length} ${store.breakdownView}`;
		if (toggle.textContent !== toggleText) toggle.textContent = toggleText;
		const toggleHidden = list.length <= 10;
		if (toggle.hidden !== toggleHidden) toggle.hidden = toggleHidden;

		if (!list.length) {
			for (const entry of modelEntries.splice(0)) entry.row.remove();
			const colspan = columns.length + 1;
			const text = `no ${store.breakdownView} in ${periodNote}`;
			if (!emptyRowNode) {
				emptyRowNode = emptyRow("", colspan);
				body.append(emptyRowNode);
			} else if (!emptyRowNode.parentElement) {
				body.append(emptyRowNode);
			}
			const cell = /** @type {HTMLTableCellElement} */ (emptyRowNode.children[0]);
			if (cell.colSpan !== colspan) cell.colSpan = colspan;
			if (cell.textContent !== text) cell.textContent = text;
			return;
		}
		if (emptyRowNode?.parentElement) emptyRowNode.remove();

		let maxTokens = 1;
		let listTotal = 0;
		for (const item of list) {
			if (item.total > maxTokens) maxTokens = item.total;
			listTotal += item.total;
		}
		const periodTotal = stats.periods[store.activePeriod]?.total;
		const totalTokens = Math.max(1, periodTotal || listTotal);
		const visibleCount = store.showAllModels ? list.length : Math.min(list.length, 10);
		for (const entry of modelEntries.splice(visibleCount)) entry.row.remove();
		const entering = visibleCount > modelEntries.length;

		const shouldAnimate = animate && !reducedMotion.matches;
		if (tableReady !== shouldAnimate) {
			table.classList.toggle("ready", shouldAnimate);
			tableReady = shouldAnimate;
		}
		/** @type {{ entry: ModelEntry; transform: string }[]} */
		const deferred = [];
		for (let index = 0; index < visibleCount; index++) {
			const item = list[index];
			if (!item) continue;
			let entry = modelEntries[index];
			let isNew = false;
			if (!entry) {
				const row = el("tr");
				row.dataset.row = "1";
				const { cell: nameCell, name, fill } = meterCell();
				const cells = columns.map((column) => ({ cell: el("td", column.className), column }));
				row.append(nameCell, ...cells.map(({ cell }) => cell));
				body.append(row);
				entry = { row, name, fill, cells, nameText: "", fillTransform: "scaleX(0)" };
				modelEntries.push(entry);
				isNew = true;
			}
			const nameText = "project" in item ? item.project : item.model;
			if (entry.nameText !== nameText) {
				entry.name.textContent = nameText;
				entry.nameText = nameText;
			}
			for (const cellEntry of entry.cells) {
				const text = cellEntry.column.text(item, totalTokens);
				if (cellEntry.text !== text) {
					cellEntry.cell.textContent = text;
					cellEntry.text = text;
				}
				if (cellEntry.column.label === "tokens") {
					const title = `${full(item.total)} tokens`;
					if (cellEntry.title !== title) {
						cellEntry.cell.title = title;
						cellEntry.title = title;
					}
				}
			}
			const ratio = Math.max(0.02, item.total / maxTokens);
			const transform = `scaleX(${ratio.toFixed(5)})`;
			if (shouldAnimate && entering && isNew) deferred.push({ entry, transform });
			else if (entry.fillTransform !== transform) {
				entry.fill.style.transform = transform;
				entry.fillTransform = transform;
			}
		}
		if (deferred.length) {
			env.requestAnimationFrame(() => {
				if (frame !== modelFrame) return;
				for (const { entry, transform } of deferred) {
					entry.fill.style.transform = transform;
					entry.fillTransform = transform;
				}
			});
		}
	};

	const renderSource = () => {
		const [source, count] = [store.panel?.meta?.source || "latest", store.panel?.meta?.processes ?? 1];
		for (const radio of sourceRadios) radio.checked = source === radio.value;
		$("proc-count").textContent = `${count} pi ${count === 1 ? "process" : "processes"}`;
	};

	let sessionBuilt = false;
	/** @type {SessionPair[]} */
	let sessionPairs = [];
	/** @type {WindowEntry[]} */
	let windowEntries = [];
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
		if (!sessionBuilt) {
			sessionBuilt = true;
			box.replaceChildren();
			for (const [key] of pairs) {
				const [pair, dd] = [el("div", "pair"), el("dd")];
				/** @type {SessionPair} */
				const entry = { key, dd, value: el("span"), tone: "", fillTone: "" };
				if (key === "context") {
					const [meter, fill] = [el("span", "ctx-meter"), el("span", "ctx-fill")];
					meter.append(fill);
					dd.append(meter);
					entry.meter = meter;
					entry.fill = fill;
				}
				dd.append(entry.value);
				pair.append(el("dt", "", key), dd);
				box.append(pair);
				sessionPairs.push(entry);
			}
		}
		pairs.forEach(([key, valueText, tone], index) => {
			const entry = sessionPairs[index];
			if (!entry) return;
			if (key === "context") {
				const hasMeter = ctxPercent != null;
				if (entry.meter && entry.meterShown !== hasMeter) {
					entry.meter.style.display = hasMeter ? "" : "none";
					entry.meterShown = hasMeter;
				}
				if (ctxPercent != null && entry.fill) {
					const width = `${Math.min(100, Math.max(0, ctxPercent))}%`;
					if (entry.fillWidth !== width) {
						entry.fill.style.width = width;
						entry.fillWidth = width;
					}
					if (entry.fillTone !== ctxTone) {
						entry.fill.dataset.tone = ctxTone;
						entry.fillTone = ctxTone;
					}
				}
			}
			if (entry.valueText !== valueText) {
				entry.value.textContent = valueText;
				entry.valueText = valueText;
			}
			if (entry.tone !== tone) {
				entry.dd.dataset.tone = tone;
				entry.tone = tone;
			}
		});
		const [windows, wrap, tbody] = [meta.windows || [], $("windows-wrap"), $("windows")];
		const showWindows = windows.length > 1;
		if (wrap.hidden !== !showWindows) wrap.hidden = !showWindows;
		if (!showWindows) {
			if (windowEntries.length) {
				for (const entry of windowEntries) entry.row.remove();
				windowEntries = [];
			}
			return;
		}
		for (const entry of windowEntries.splice(windows.length)) entry.row.remove();
		for (let index = 0; index < windows.length; index++) {
			const win = windows[index];
			if (!win) continue;
			let entry = windowEntries[index];
			if (!entry) {
				const row = el("tr");
				const cells = [el("td", "win-proj"), el("td"), el("td"), el("td", "n"), el("td", "n"), el("td", "n")];
				row.append(...cells);
				tbody.append(row);
				entry = { row, cells, texts: ["", "", "", "", "", ""] };
				windowEntries.push(entry);
			}
			const selected = Boolean(win.selected);
			if (entry.row.classList.contains("selected") !== selected) entry.row.classList.toggle("selected", selected);
			const texts = [
				win.project || "—", win.branch || "—", win.model || "—",
				win.contextPercent != null ? `${win.contextPercent}%` : "—", compact(win.sessionTokens || 0),
				win.streaming ? "streaming" : win.selected ? "selected" : "idle",
			];
			for (let cellIndex = 0; cellIndex < texts.length; cellIndex++) {
				const cell = entry.cells[cellIndex];
				const text = texts[cellIndex];
				if (!cell || text === undefined || entry.texts[cellIndex] === text) continue;
				cell.textContent = text;
				entry.texts[cellIndex] = text;
			}
		}
	};

	const tickSession = () => {
		const meta = store.panel?.meta;
		if (!meta) return;
		const entry = sessionPairs.find((pair) => pair.key === "elapsed");
		if (!entry) return;
		const valueText = meta.startedAt ? duration(meta.startedAt) : "—";
		if (entry.valueText === valueText) return;
		entry.value.textContent = valueText;
		entry.valueText = valueText;
	};

	return { renderModels, renderSource, renderSession, tickSession };
}
