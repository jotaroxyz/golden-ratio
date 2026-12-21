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

	/** @param {HTMLElement} box @param {readonly (readonly [SessionScopeId, string])[]} metas */
	const ensureScopeCards = (box, metas) => {
		if (box.querySelectorAll(":scope > .period").length === metas.length) return;
		box.replaceChildren(...metas.map(([key, label]) => periodCard("scope", key, label, "0 tokens", (btn) => {
			if (store.activeSessionScope === key) return;
			store.activeSessionScope = key;
			store.showAllSessionTools = false;
			updateScopeCards();
			for (const scopeBox of [$("session-periods"), $("session-counts")]) syncInk(scopeBox, scopeBox.querySelector('.period[data-active="true"]'), true);
			renderSessionScope();
			renderSessionTools();
			renderSessionBreakdown();
		})));
	};

	const updateScopeCards = () => {
		for (const [box, metas] of /** @type {const} */ ([[$("session-periods"), SESSION_TIME_META], [$("session-counts"), SESSION_COUNT_META]])) {
			for (const [key] of metas) {
				const btn = /** @type {HTMLElement | null} */ (box.querySelector(`.period[data-scope="${key}"]`));
				if (!btn) continue;
				const scope = store.panel?.sessions?.scopes?.[key];
				const [sessions, totalCost] = [full(scope?.sessions ?? 0), num(scope?.totals?.cost)];
				paintPeriod(btn, { active: key === store.activeSessionScope, value: sessions, title: `${sessions} sessions`, cost: totalCost > 0 ? cost(totalCost) : null,
					meta: `${compact(scope?.totals?.total ?? 0)} tokens · ${full(scope?.totals?.messages ?? 0)} turns` });
			}
		}
	};

	const renderSessionScope = () => {
		const scope = getSessionScope();
		const [sessions, totals] = [num(scope?.sessions), scope?.totals];
		const [tokens, costValue] = [num(totals?.total), num(totals?.cost)];
		const [toolCalls, toolErrors] = [num(scope?.toolCalls), num(scope?.toolErrors)];
		const prompts = num(scope?.userMessages);
		$("session-hero-count").textContent = full(sessions);
		$("session-hero-cost").textContent = sessions > 0 ? cost(costValue) : "—";
		$("session-hero-sub").textContent = `${full(totals?.messages ?? 0)} turns · ${full(toolCalls)} tool calls · ${full(prompts)} prompts`;
		$("session-hero-tokens").textContent = `${compact(tokens)} tokens · ${cents(costValue)}`;
		$("session-shape-note").textContent = sessionScopeLabel();

		const errorPct = toolErrors && toolCalls ? (toolErrors / toolCalls) * 100 : 0;
		const errorText = errorPct <= 0 ? "0%" : `${errorPct < 0.1 ? errorPct.toFixed(2) : errorPct.toFixed(1)}%`;

		const { heaviest, longest, tooliest } = /** @type {NonNullable<SessionScopeStats["records"]>} */ (scope?.records ?? {});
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

	const renderSessionBreakdown = () => {
		const [scope, isProjects] = [getSessionScope(), store.sessionBreakdownView === "projects"];
		const [list, scopeLabel] = [/** @type {(SessionProjectRow | SessionModelRow)[]} */ (isProjects ? (scope?.projects || []) : (scope?.models || [])), sessionScopeLabel()];
		const singular = isProjects ? "project" : "model";
		$("session-breakdown-note").textContent = store.sessionBreakdownView;
		$("session-breakdown-count").textContent = list.length
			? `${full(list.length)} ${list.length === 1 ? singular : store.sessionBreakdownView} · ${scopeLabel}`
			: scopeLabel;
		const columns = breakdownColumns.filter((column) => isProjects || column.label !== "tools");
		const headCells = [{ label: singular, className: "" }, ...columns.map((column) => ({ label: column.label, className: column.className }))];
		$("session-breakdown-head").replaceChildren(headerRow(headCells));
		const body = $("session-breakdown");

		if (!list.length) return void body.replaceChildren(emptyRow(`no ${store.sessionBreakdownView} in ${scopeLabel}`, columns.length + 1));
		body.replaceChildren();
		const [totalTokens, maxTokens] = [Math.max(1, num(scope?.totals?.total)), Math.max(1, ...list.map((item) => num(item.total)))];
		for (const item of list) {
			const row = el("tr");
			const label = "project" in item ? (item.label || item.project) : item.model;
			const { cell: nameCell } = meterCell(label, `scaleX(${Math.max(0.02, num(item.total) / maxTokens).toFixed(5)})`);
			row.append(nameCell, ...columns.map((column) => el("td", column.className, column.text(item, totalTokens))));
			body.append(row);
		}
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

	const renderSessionList = () => {
		const list = store.panel?.sessions?.recent || [];
		const [box, totalSessions] = [$("session-list"), num(store.panel?.sessions?.scopes?.allTime?.sessions)];
		$("session-list-count").textContent = list.length ? `${full(list.length)} of ${full(totalSessions)} sessions` : "no sessions yet";
		if (!list.length) return void box.replaceChildren(el("div", "session-empty", "no sessions recorded"));
		box.replaceChildren();
		const head = el("div", "session-list-head");
		/** @type {readonly (readonly [string, string])[]} */
		const headers = [
			["sr-idx", "#"], ["sr-date", "when"], ["sr-project", "project"], ["sr-model", "model"], ["sr-num", "span"],
			["sr-num", "turns"], ["sr-num", "tools"], ["sr-num", "tokens"], ["sr-num", "cost"],
		];
		for (const [className, label] of headers) head.append(el("span", className, label));
		box.append(head);

		const entries = /** @type {{ row: HTMLButtonElement; detail: HTMLElement; session: PanelSessionRow; built: boolean }[]} */ ([]);
		for (const [index, session] of list.entries()) {
			if (!session) continue;
			const [entry, row, detail] = [el("div", "session-entry"), el("button", "session-row"), el("div", "session-detail")];
			row.type = "button";
			row.setAttribute("aria-expanded", String(store.expandedSessionId === session.id));
			row.append(
				el("span", "sr-idx", String(index + 1).padStart(2, "0")),
				el("span", "sr-date", `${localDateKey(new Date(session.endedAt))} ${clock(session.endedAt)}`),
				el("span", "sr-project", session.label || session.project || "unknown"),
				el("span", "sr-model", session.models?.[0]?.model || "—"),
				el("span", "sr-num", fmtSpan(session.durationMs)),
				el("span", "sr-num", full(session.totals.messages)),
				el("span", "sr-num", full(session.toolCalls)),
				el("span", "sr-num sr-tokens", compact(session.totals.total)),
				el("span", "sr-num sr-cost", cost(session.totals.cost)),
			);
			detail.hidden = true;
			const record = { row, detail, session, built: false };
			row.addEventListener("click", () => {
				const opening = store.expandedSessionId !== session.id;
				store.expandedSessionId = opening ? session.id : "";
				for (const other of entries) {
					const open = opening && other === record;
					other.row.setAttribute("aria-expanded", String(open));
					other.detail.hidden = !open;
					if (open && !other.built) {
						buildSessionDetail(other.session, other.detail);
						other.built = true;
					}
				}
			});
			entry.append(row, detail);
			box.append(entry);
			entries.push(record);
			if (store.expandedSessionId === session.id) {
				detail.hidden = false;
				buildSessionDetail(session, detail);
				record.built = true;
			}
		}

		if (store.expandedSessionId && !entries.some((entry) => entry.session.id === store.expandedSessionId)) store.expandedSessionId = "";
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
				renderSessionBreakdown();
			});
			$("session-tools-toggle").addEventListener("click", () => {
				store.showAllSessionTools = !store.showAllSessionTools;
				renderSessionTools();
			});
		},
	};
}
