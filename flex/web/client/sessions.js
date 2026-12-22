// @ts-check
/** @import { PageContext, DashboardPage, SessionScopeId } from "./client.js" */
/** @import { SessionScopeStats, PanelSessionRow, SessionProjectRow, SessionModelRow } from "../../session-stats.ts" */
import { cents, clock, compact, cost, full, localDateKey, num, percent } from "./format.js";
import { cacheHitRate, mixBreakdown, promptTokenCount, SESSION_COUNT_META, SESSION_SCOPE_META, SESSION_TIME_META, sharePercent } from "./metrics.js";

/** @param {unknown} value */
const fmtSpan = (value) => {
	const total = Math.max(0, Math.floor(num(value) / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24
		? `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`
		: `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
};

/** @param {number} total @param {number} count @param {(value: number) => string} format */
const averageText = (total, count, format) => (count > 0 ? format(total / count) : "—");

/** @param {PageContext} ctx @returns {DashboardPage} */
export function createSessionsPage(ctx) {
	const { store, ui } = ctx;
	const { $, el, syncInk, meterCell, emptyRow, headerRow, recCards, periodCard, paintPeriod, segmentLegend, breakdownColumns } = ui;

	const sessionScopeLabel = () => SESSION_SCOPE_META.get(store.activeSessionScope) || store.activeSessionScope;

	/** @returns {SessionScopeStats | null} */
	const getSessionScope = () => store.panel?.sessions?.scopes?.[store.activeSessionScope] ?? null;

	let showAllBreakdown = false;
	let scopeCardsSignature = "";
	let sessionScopeSignature = "";
	let toolsSignature = "";
	let breakdownSignature = "";
	let breakdownViewKey = "";
	let breakdownEmpty = false;
	/** @type {Map<string, { row: HTMLTableRowElement; nameNode: HTMLElement; fill: HTMLElement; cells: HTMLTableCellElement[]; name: string; transform: string }>} */
	const breakdownRows = new Map();
	/** @type {HTMLButtonElement | null} */
	let breakdownToggle = null;
	/** @type {Map<string, { entry: HTMLElement; row: HTMLButtonElement; detail: HTMLElement; cells: HTMLElement[]; session: PanelSessionRow; key: string; detailSignature: string }>} */
	const sessionEntries = new Map();
	/** @type {HTMLElement | null} */
	let sessionListHead = null;
	let sessionListEmpty = false;

	/** @param {SessionScopeStats | null | undefined} scope */
	const scopeCardSignature = (scope) => `${scope?.sessions ?? 0}:${num(scope?.totals?.total)}:${num(scope?.totals?.cost)}:${num(scope?.totals?.messages)}`;

	/** @param {HTMLElement} box @param {readonly (readonly [SessionScopeId, string])[]} metas */
	const ensureScopeCards = (box, metas) => {
		if (box.querySelectorAll(":scope > .period").length === metas.length) return;
		box.replaceChildren(...metas.map(([key, label]) => periodCard("scope", key, label, "0 tokens", (btn) => {
			if (store.activeSessionScope === key) return;
			store.activeSessionScope = key;
			store.showAllSessionTools = false;
			showAllBreakdown = false;
			updateScopeCards();
			for (const scopeBox of [$("session-periods"), $("session-counts")]) syncInk(scopeBox, scopeBox.querySelector('.period[data-active="true"]'), true);
			renderSessionScope();
			renderSessionTools();
			renderSessionBreakdown();
		})));
		scopeCardsSignature = "";
	};

	const updateScopeCards = () => {
		const scopes = store.panel?.sessions?.scopes;
		const signature = `${store.activeSessionScope}\u0000${SESSION_TIME_META.map(([key]) => `${key}=${scopeCardSignature(scopes?.[key])}`).join(",")}\u0000${SESSION_COUNT_META.map(([key]) => `${key}=${scopeCardSignature(scopes?.[key])}`).join(",")}`;
		if (signature === scopeCardsSignature) return;
		scopeCardsSignature = signature;
		for (const [box, metas] of /** @type {const} */ ([[$("session-periods"), SESSION_TIME_META], [$("session-counts"), SESSION_COUNT_META]])) {
			for (const [key] of metas) {
				const btn = /** @type {HTMLElement | null} */ (box.querySelector(`.period[data-scope="${key}"]`));
				if (!btn) continue;
				const scope = scopes?.[key];
				const [sessions, totalCost] = [full(scope?.sessions ?? 0), num(scope?.totals?.cost)];
				paintPeriod(btn, { active: key === store.activeSessionScope, value: sessions, title: `${sessions} sessions`, cost: totalCost > 0 ? cost(totalCost) : null,
					meta: `${compact(scope?.totals?.total ?? 0)} tokens · ${full(scope?.totals?.messages ?? 0)} turns` });
			}
		}
	};

	const renderSessionScope = () => {
		const scope = getSessionScope();
		const totals = scope?.totals;
		const { heaviest, longest, tooliest } = /** @type {NonNullable<SessionScopeStats["records"]>} */ (scope?.records ?? {});
		const signature = [
			store.activeSessionScope, scope?.sessions ?? 0,
			num(totals?.total), num(totals?.cost), num(totals?.messages), num(totals?.input), num(totals?.cacheRead), num(totals?.cacheWrite),
			num(scope?.toolCalls), num(scope?.toolErrors), num(scope?.toolDurationMs), num(scope?.assistantMs), num(scope?.userMessages),
			num(scope?.longestRun), num(scope?.peakContext), num(scope?.compactions), num(scope?.activeMs),
			heaviest ? `${heaviest.label}|${heaviest.date}|${num(heaviest.total)}` : "",
			longest ? `${longest.label}|${longest.date}|${num(longest.durationMs)}` : "",
			tooliest ? `${tooliest.label}|${tooliest.date}|${num(tooliest.toolCalls)}` : "",
		].join("\u0000");
		if (signature === sessionScopeSignature) return;
		sessionScopeSignature = signature;

		const [sessions, tokens, costValue] = [num(scope?.sessions), num(totals?.total), num(totals?.cost)];
		const [toolCalls, toolErrors] = [num(scope?.toolCalls), num(scope?.toolErrors)];
		const prompts = num(scope?.userMessages);
		$("session-hero-count").textContent = full(sessions);
		$("session-hero-cost").textContent = sessions > 0 ? cost(costValue) : "—";
		$("session-hero-sub").textContent = `${full(totals?.messages ?? 0)} turns · ${full(toolCalls)} tool calls · ${full(prompts)} prompts`;
		$("session-hero-tokens").textContent = `${compact(tokens)} tokens · ${cents(costValue)}`;
		$("session-shape-note").textContent = sessionScopeLabel();

		const errorPct = toolErrors && toolCalls ? (toolErrors / toolCalls) * 100 : 0;
		const errorText = errorPct <= 0 ? "0%" : `${errorPct < 0.1 ? errorPct.toFixed(2) : errorPct.toFixed(1)}%`;

		const autonomy = prompts > 0 ? `${(num(totals?.messages) / prompts).toFixed(1)}×` : "—";
		const peakContext = num(scope?.peakContext);
		const compactions = num(scope?.compactions);
		const noSession = "no sessions yet";
		recCards($("session-records"), [
			{ label: "avg tokens", val: averageText(tokens, sessions, (v) => compact(v)), sub: `${compact(tokens)} across ${full(sessions)}` },
			{ label: "avg cost", val: averageText(costValue, sessions, (v) => cost(v)), sub: `${cost(costValue)} total` },
			{ label: "avg turns", val: averageText(num(totals?.messages), sessions, (v) => v.toFixed(1)), sub: `${full(totals?.messages ?? 0)} turns` },
			{ label: "avg tools", val: averageText(toolCalls, sessions, (v) => v.toFixed(1)), sub: `${full(toolCalls)} calls` },
			{ label: "cache hit", val: promptTokenCount(totals) > 0 ? `${Math.round(cacheHitRate(totals))}%` : "—", sub: `${compact(totals?.cacheRead ?? 0)} reused` },
			{ label: "autonomy", val: autonomy, sub: `${full(scope?.longestRun ?? 0)} max run` },
			{ label: "tool errors", val: errorText, sub: `${full(toolErrors)} of ${full(toolCalls)} calls`, tone: toolErrors > 0 ? "warn" : "" },
			{ label: "tool time", val: fmtSpan(scope?.toolDurationMs ?? 0), sub: `${fmtSpan(scope?.assistantMs ?? 0)} model` },
			{ label: "heaviest session", val: heaviest ? compact(heaviest.total) : "—", sub: heaviest ? `${heaviest.label} · ${heaviest.date}` : noSession },
			{ label: "longest session", val: longest ? fmtSpan(longest.durationMs) : "—", sub: longest ? `${longest.label} · ${longest.date}` : noSession },
			{ label: "most tools", val: tooliest ? full(tooliest.toolCalls) : "—", sub: tooliest ? `${tooliest.label} · ${tooliest.date}` : noSession },
			{ label: "peak context", val: peakContext > 0 ? compact(peakContext) : "—",
				sub: compactions > 0 ? `${full(compactions)} context events` : "largest prompt" },
		]);
		renderSessionTime(scope);
	};

	/** @param {SessionScopeStats | null | undefined} scope */
	const renderSessionTime = (scope) => {
		const [box, sessions, head] = [$("session-time"), num(scope?.sessions), el("div", "tl-head")];
		head.append(
			el("span", "mini-label", "wall time"),
			el("span", "breakdown-count", sessions > 0 ? `${fmtSpan(scope?.activeMs ?? 0)} span across ${full(sessions)} sessions` : "no sessions in scope"),
		);
		box.replaceChildren(head);
		if (sessions <= 0) return void box.append(el("div", "tl-empty", "no activity in this scope"));

		const [activeMs, modelMs] = [num(scope?.activeMs), num(scope?.assistantMs)];
		const toolsMs = num(scope?.toolDurationMs);
		const [bar, legend] = [el("div", "tl-bar"), el("div", "tl-legend")];
		/** @type {readonly (readonly [string, string, number])[]} */
		const parts = [["model", "model", modelMs], ["tools", "tools", toolsMs], ["other", "unattributed", Math.max(0, activeMs - modelMs - toolsMs)]];
		segmentLegend(bar, legend, "tl-seg", parts.map(([kind, label, value]) => {
			const pct = (value / Math.max(1, activeMs, modelMs + toolsMs)) * 100;
			return { kind, width: `${pct.toFixed(2)}%`, segTitle: `${label}: ${fmtSpan(value)} (${pct.toFixed(1)}%)`,
				text: `${label} ${fmtSpan(value)} · ${percent(pct)}`, title: `${label}: ${fmtSpan(value)}` };
		}));
		box.append(bar, legend);
	};

	const renderSessionTools = () => {
		const scope = getSessionScope();
		const [list, body] = [scope?.tools || [], $("session-tools")];
		const [scopeLabel, totalCalls] = [sessionScopeLabel(), num(scope?.toolCalls)];
		const signature = `${store.activeSessionScope}\u0000${scopeLabel}\u0000${totalCalls}\u0000${store.showAllSessionTools}\u0000${list.map((item) => `${item.tool}:${item.calls}:${item.errors}:${item.durationMs}`).join("|")}`;
		if (signature === toolsSignature) return;
		toolsSignature = signature;
		const maxCalls = Math.max(1, ...list.map((item) => num(item.calls)));
		const countText = list.length
			? `${full(list.length)} ${list.length === 1 ? "tool" : "tools"} · ${full(totalCalls)} calls · ${scopeLabel}`
			: `${scopeLabel} · no tool calls`;
		$("session-tools-count").textContent = countText;

		if (!list.length) {
			$("session-tools-toggle").hidden = true;
			body.replaceChildren(emptyRow(`no tool calls in ${scopeLabel}`, 6));
			return;
		}
		body.replaceChildren();
		for (const item of list.slice(0, store.showAllSessionTools ? list.length : 10)) {
			const row = el("tr");
			const { cell: nameCell } = meterCell(item.tool, `scaleX(${Math.max(0.02, num(item.calls) / maxCalls).toFixed(5)})`);
			row.dataset.tool = item.tool;
			row.append(nameCell, el("td", "n pct", `${sharePercent(item.calls, totalCalls)}%`), el("td", "n", full(item.calls)),
				el("td", `n pct${num(item.errors) > 0 ? " err" : ""}`, full(item.errors)),
				el("td", "n pct", num(item.calls) > 0 ? fmtSpan(num(item.durationMs) / num(item.calls)) : "—"), el("td", "n", fmtSpan(item.durationMs)));
			body.append(row);
		}
		Object.assign($("session-tools-toggle"), { hidden: list.length <= 10, textContent: store.showAllSessionTools ? "show top 10" : `show all ${list.length} tools` });
	};

	/** @returns {HTMLButtonElement | null} */
	const ensureBreakdownToggle = () => {
		if (breakdownToggle && breakdownToggle.parentElement) return breakdownToggle;
		const parent = $("session-breakdown").closest("table")?.parentElement;
		if (!parent) return null;
		const foot = el("div", "models-foot");
		const toggle = /** @type {HTMLButtonElement} */ (el("button", "tbtn"));
		toggle.type = "button";
		toggle.hidden = true;
		toggle.addEventListener("click", () => {
			showAllBreakdown = !showAllBreakdown;
			renderSessionBreakdown();
		});
		foot.append(toggle);
		parent.append(foot);
		breakdownToggle = toggle;
		return toggle;
	};

	const renderSessionBreakdown = () => {
		const scope = getSessionScope();
		const isProjects = store.sessionBreakdownView === "projects";
		const list = /** @type {(SessionProjectRow | SessionModelRow)[]} */ (isProjects ? (scope?.projects || []) : (scope?.models || []));
		const scopeLabel = sessionScopeLabel();
		const viewKey = isProjects ? "projects" : "models";
		const visible = list.slice(0, showAllBreakdown ? list.length : 10);
		/** @param {SessionProjectRow | SessionModelRow} item */
		const itemKey = (item) => ("project" in item ? item.project : item.model);
		const [totalTokens, maxTokens] = [Math.max(1, num(scope?.totals?.total)), Math.max(1, ...list.map((item) => num(item.total)))];
		const signature = [
			store.activeSessionScope, store.sessionBreakdownView, showAllBreakdown, scopeLabel, viewKey,
			list.length, totalTokens, maxTokens,
			visible.map((item) => `${itemKey(item)}:${num(item.total)}:${num(item.cost)}:${num(item.messages)}:${num(item.sessions)}:${"toolCalls" in item ? num(item.toolCalls) : 0}:${"label" in item ? item.label : ""}`).join("|"),
		].join("\u0000");
		if (signature === breakdownSignature && breakdownViewKey === viewKey) return;
		breakdownSignature = signature;
		const viewChanged = breakdownViewKey !== viewKey;
		breakdownViewKey = viewKey;
		const singular = isProjects ? "project" : "model";
		$("session-breakdown-note").textContent = store.sessionBreakdownView;
		$("session-breakdown-count").textContent = list.length
			? `${full(list.length)} ${list.length === 1 ? singular : store.sessionBreakdownView} · ${scopeLabel}`
			: scopeLabel;
		const columns = breakdownColumns.filter((column) => isProjects || column.label !== "tools");
		if (viewChanged) {
			const headCells = [{ label: singular, className: "" }, ...columns.map((column) => ({ label: column.label, className: column.className }))];
			$("session-breakdown-head").replaceChildren(headerRow(headCells));
		}
		const body = $("session-breakdown");
		const toggle = ensureBreakdownToggle();
		if (toggle) {
			const hidden = list.length <= 10;
			if (toggle.hidden !== hidden) toggle.hidden = hidden;
			const label = showAllBreakdown ? "show top 10" : `show all ${list.length} ${store.sessionBreakdownView}`;
			if (toggle.textContent !== label) toggle.textContent = label;
		}
		if (!list.length) {
			breakdownRows.clear();
			breakdownEmpty = true;
			body.replaceChildren(emptyRow(`no ${store.sessionBreakdownView} in ${scopeLabel}`, columns.length + 1));
			return;
		}
		if (viewChanged || breakdownEmpty) {
			body.replaceChildren();
			breakdownRows.clear();
			breakdownEmpty = false;
		}
		const visibleKeys = new Set(visible.map(itemKey));
		for (const [key, entry] of breakdownRows) {
			if (!visibleKeys.has(key)) {
				entry.row.remove();
				breakdownRows.delete(key);
			}
		}
		/** @type {HTMLTableRowElement[]} */
		const orderedRows = [];
		visible.forEach((item) => {
			const key = itemKey(item);
			let entry = breakdownRows.get(key);
			if (!entry) {
				const row = el("tr");
				const { cell: nameCell, name: nameNode, fill } = meterCell("");
				const cells = columns.map((column) => el("td", column.className));
				row.append(nameCell, ...cells);
				entry = { row, nameNode, fill, cells, name: "", transform: "" };
				breakdownRows.set(key, entry);
			}
			const current = entry;
			const label = "project" in item ? (item.label || item.project) : item.model;
			if (current.name !== label) {
				current.nameNode.textContent = label;
				current.name = label;
			}
			const transform = `scaleX(${Math.max(0.02, num(item.total) / maxTokens).toFixed(5)})`;
			if (current.transform !== transform) {
				current.fill.style.transform = transform;
				current.transform = transform;
			}
			columns.forEach((column, columnIndex) => {
				const cell = current.cells[columnIndex];
				if (!cell) return;
				const text = column.text(item, totalTokens);
				if (cell.textContent !== text) cell.textContent = text;
			});
			orderedRows.push(current.row);
		});
		let ordered = body.children.length === orderedRows.length;
		if (ordered) {
			for (let i = 0; i < orderedRows.length; i++) {
				if (body.children[i] !== orderedRows[i]) {
					ordered = false;
					break;
				}
			}
		}
		if (!ordered) body.append(...orderedRows);
	};

	/** @param {string} title @param {string[]} cells */
	const detailRow = (title, cells) => {
		const row = Object.assign(el("div", "detail-row"), { title });
		row.append(el("b", "", cells[0] ?? ""), ...cells.slice(1).map((value) => el("span", "", value)));
		return row;
	};

	/** @param {PanelSessionRow} session @param {HTMLElement} container */
	const buildSessionDetail = (session, container) => {
		container.replaceChildren();

		const [inner, timing, pairs] = [el("div", "session-detail-inner"), el("div", "detail-block"), el("dl", "detail-pairs")];
		/** @type {readonly (readonly [string, string])[]} */
		const details = [
			["started", `${localDateKey(new Date(session.startedAt))} ${clock(session.startedAt)}`],
			["ended", `${localDateKey(new Date(session.endedAt))} ${clock(session.endedAt)}`],
			["span", fmtSpan(session.durationMs)], ["active days", full(session.activeDays)],
			["turns", full(session.totals.messages)], ["prompts", full(session.userMessages)],
			["assistant time", fmtSpan(session.assistantMs)], ["tool time", fmtSpan(session.toolDurationMs)],
			["tool errors", `${full(session.toolErrors)} / ${full(session.toolCalls)}`], ["unattended run", `${full(session.longestRun)} turns`],
			["peak context", num(session.peakContext) > 0 ? `${compact(session.peakContext)} tokens` : "—"], ["context events", full(session.compactions)],
			...(promptTokenCount(session.totals) > 0 ? [/** @type {readonly [string, string]} */ (["cache hit", `${Math.round(cacheHitRate(session.totals))}%`])] : []),
			...(num(session.assistantMs) > 0 ? [/** @type {readonly [string, string]} */ ([
				"model rate",
				`${compact(num(session.totals.total) / (num(session.assistantMs) / 60_000))} tok/min`,
			])] : []),
		];
		for (const [label, value] of details) {
			const pair = el("div", "detail-pair");
			pair.append(el("dt", "", label), el("dd", "", value));
			pairs.append(pair);
		}

		timing.append(el("span", "detail-label", "timing"), pairs);
		inner.append(timing);

		const [ledger, head] = [el("div", "detail-block"), el("div", "detail-token-head")];
		head.append(
			el("span", "detail-token-total", compact(session.totals.total)),
			el("span", "detail-token-unit", "tokens"),
			el("span", "detail-token-cost", cost(session.totals.cost)),
		);
		ledger.append(el("span", "detail-label", "tokens"), head);
		const mix = el("div", "detail-mix");
		const legend = el("div", "detail-mix-legend");
		segmentLegend(mix, legend, "detail-mix-seg", mixBreakdown(session.totals).map(({ label, color, value, pct }) => ({
			color, width: `${pct.toFixed(2)}%`, segTitle: `${label}: ${full(value)} tokens`,
			text: `${label} ${percent(pct)}`, title: `${full(value)} tokens`,
		})));
		ledger.append(mix, legend);
		if (session.stops?.length) {
			const stops = el("div", "detail-stops");
			for (const stop of session.stops) {
				const chip = el("span", "stop-chip", `${stop.reason} ${full(stop.count)}`);
				if (stop.reason === "error" || stop.reason === "aborted") chip.dataset.tone = "warn";
				stops.append(chip);
			}
			ledger.append(stops);
		}
		inner.append(ledger);

		/** @template T @param {string} cls @param {string} label @param {readonly T[] | undefined} items @param {string} empty @param {(item: T) => HTMLElement} render */
		const detailGrid = (cls, label, items, empty, render) => {
			const block = el("div", "detail-block full");
			block.append(el("span", "detail-label", label));
			if (items?.length) {
				const grid = el("div", cls);
				for (const item of items) grid.append(render(item));
				block.append(grid);
			} else block.append(el("div", "detail-empty", empty));
			return block;
		};
		inner.append(detailGrid(
			"detail-tools",
			`tools · ${full(session.toolCalls)} calls · ${full(session.toolErrors)} errors`,
			session.tools,
			"no tool calls in this session",
			(tool) => detailRow(
				`${tool.tool}: ${full(tool.calls)} calls, ${full(tool.errors)} errors, ${fmtSpan(tool.durationMs)}`,
				[tool.tool, `${full(tool.calls)}×`, tool.errors > 0 ? `${full(tool.errors)} err` : "—", fmtSpan(tool.durationMs)],
			),
		));
		inner.append(detailGrid(
			"detail-models",
			"models",
			session.models,
			"no model usage recorded",
			(model) => detailRow(
				`${model.model}: ${full(model.messages)} turns, ${full(model.total)} tokens, ${cost(model.cost)}`,
				[model.model, `${full(model.messages)}t`, compact(model.total), cost(model.cost)],
			),
		));
		container.append(inner);
	};

	/** @param {string} sessionKey */
	const ensureSessionDetail = (sessionKey) => {
		const entry = sessionEntries.get(sessionKey);
		if (!entry) return;
		const signature = JSON.stringify(entry.session);
		if (entry.detailSignature === signature) return;
		buildSessionDetail(entry.session, entry.detail);
		entry.detailSignature = signature;
	};

	/** @param {string} sessionKey */
	const toggleSession = (sessionKey) => {
		const opening = store.expandedSessionId !== sessionKey;
		const previous = sessionEntries.get(store.expandedSessionId);
		store.expandedSessionId = opening ? sessionKey : "";
		if (previous) {
			previous.row.setAttribute("aria-expanded", "false");
			previous.detail.hidden = true;
		}
		if (opening) {
			const next = sessionEntries.get(sessionKey);
			if (!next) return;
			next.row.setAttribute("aria-expanded", "true");
			next.detail.hidden = false;
			ensureSessionDetail(sessionKey);
		}
	};

	/** @param {readonly PanelSessionRow[]} list @returns {string[]} */
	const sessionRowKeys = (list) => {
		/** @type {Map<string, number>} */
		const seen = new Map();
		return list.map((session) => {
			const base = session.key || JSON.stringify([session.id, session.project, session.label, session.startedAt, session.endedAt]) || "";
			const occurrence = seen.get(base) ?? 0;
			seen.set(base, occurrence + 1);
			return `${base}\u0000${occurrence}`;
		});
	};

	const renderSessionList = () => {
		const list = (store.panel?.sessions?.recent || []).filter(Boolean);
		const rowKeys = sessionRowKeys(list);
		const [box, totalSessions] = [$("session-list"), num(store.panel?.sessions?.scopes?.allTime?.sessions)];
		const countNode = $("session-list-count");
		const countText = list.length ? `${full(list.length)} of ${full(totalSessions)} sessions` : "no sessions yet";
		if (countNode.textContent !== countText) countNode.textContent = countText;
		if (!list.length) {
			sessionEntries.clear();
			sessionListHead = null;
			if (!sessionListEmpty) {
				box.replaceChildren(el("div", "session-empty", "no sessions recorded"));
				sessionListEmpty = true;
			}
			return;
		}
		if (sessionListEmpty || !sessionListHead || sessionListHead.parentElement !== box) {
			const head = el("div", "session-list-head");
			/** @type {readonly (readonly [string, string])[]} */
			const headers = [
				["sr-idx", "#"], ["sr-date", "when"], ["sr-project", "project"], ["sr-model", "model"], ["sr-num", "span"],
				["sr-num", "turns"], ["sr-num", "tools"], ["sr-num", "tokens"], ["sr-num", "cost"],
			];
			for (const [className, label] of headers) head.append(el("span", className, label));
			box.replaceChildren(head);
			sessionListHead = head;
			sessionListEmpty = false;
			sessionEntries.clear();
		}

		const activeKeys = new Set();
		const classes = ["sr-idx", "sr-date", "sr-project", "sr-model", "sr-num", "sr-num", "sr-num", "sr-num sr-tokens", "sr-num sr-cost"];
		for (const [index, session] of list.entries()) {
			const sessionKey = rowKeys[index];
			if (!sessionKey) continue;
			activeKeys.add(sessionKey);
			let entry = sessionEntries.get(sessionKey);
			if (!entry) {
				const entryNode = el("div", "session-entry");
				const row = /** @type {HTMLButtonElement} */ (el("button", "session-row"));
				row.type = "button";
				const detail = el("div", "session-detail");
				detail.hidden = true;
				const cells = classes.map((className) => el("span", className));
				row.append(...cells);
				entryNode.append(row, detail);
				entry = { entry: entryNode, row, detail, cells, session, key: "", detailSignature: "" };
				sessionEntries.set(sessionKey, entry);
				row.addEventListener("click", () => toggleSession(sessionKey));
			}
			const current = entry;
			current.session = session;
			const label = session.label || session.project || "unknown";
			const model = session.models?.[0]?.model || "—";
			const key = `${index}\u0000${session.endedAt}\u0000${label}\u0000${model}\u0000${session.durationMs}\u0000${session.totals.messages}\u0000${session.toolCalls}\u0000${session.totals.total}\u0000${session.totals.cost}`;
			if (current.key !== key) {
				const cellTexts = [
					String(index + 1).padStart(2, "0"),
					`${localDateKey(new Date(session.endedAt))} ${clock(session.endedAt)}`,
					label, model, fmtSpan(session.durationMs), full(session.totals.messages),
					full(session.toolCalls), compact(session.totals.total), cost(session.totals.cost),
				];
				cellTexts.forEach((value, cellIndex) => {
					const cell = current.cells[cellIndex];
					if (cell && cell.textContent !== value) cell.textContent = value;
				});
				current.key = key;
			}
			const expanded = store.expandedSessionId === sessionKey;
			const aria = String(expanded);
			if (current.row.getAttribute("aria-expanded") !== aria) current.row.setAttribute("aria-expanded", aria);
			if (current.detail.hidden !== !expanded) current.detail.hidden = !expanded;
			if (expanded) ensureSessionDetail(sessionKey);
		}
		for (const [key, entry] of sessionEntries) {
			if (activeKeys.has(key)) continue;
			entry.entry.remove();
			sessionEntries.delete(key);
		}
		const desired = /** @type {HTMLElement[]} */ (sessionListHead ? [sessionListHead] : []);
		for (const key of rowKeys) {
			const entry = sessionEntries.get(key);
			if (entry) desired.push(entry.entry);
		}
		let ordered = desired.length === box.children.length;
		if (ordered) {
			for (let i = 0; i < desired.length; i++) {
				if (box.children[i] !== desired[i]) {
					ordered = false;
					break;
				}
			}
		}
		if (!ordered) box.append(...desired);

		if (store.expandedSessionId && !sessionEntries.has(store.expandedSessionId)) store.expandedSessionId = "";
	};

	const renderSessions = () => {
		const review = store.panel?.sessions;
		if (!review) return;

		ensureScopeCards($("session-periods"), SESSION_TIME_META);
		ensureScopeCards($("session-counts"), SESSION_COUNT_META);
		updateScopeCards();
		for (const render of [renderSessionScope, renderSessionTools, renderSessionBreakdown, renderSessionList]) render();

		$("session-cf").textContent = `${full(num(review.scopes?.allTime?.sessions))} sessions scanned`;
		$("session-cf-meta").textContent = `updated ${clock(store.panel?.stats?.updatedAt || Date.now())}`;
	};

	return {
		id: "sessions",
		label: "sessions",
		title: "Session statistics",
		hash: "#sessions",
		viewId: "page-sessions",
		render: renderSessions,
		bind() {
			ui.onSeg(ui.sessionBreakdownRadios, (radio) => {
				store.sessionBreakdownView = radio.value === "models" ? "models" : "projects";
				showAllBreakdown = false;
				renderSessionBreakdown();
			});
			$("session-tools-toggle").addEventListener("click", () => {
				store.showAllSessionTools = !store.showAllSessionTools;
				renderSessionTools();
			});
		},
	};
}
