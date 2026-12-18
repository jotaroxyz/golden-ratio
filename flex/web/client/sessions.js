// @ts-check
/// <reference path="./client.d.ts" />
/** @typedef {import('../../session-stats.ts').SessionScopeStats} SessionScopeStats */
/** @typedef {import('../../session-stats.ts').PanelSessionRow} PanelSessionRow */
/** @typedef {import('../../session-stats.ts').SessionScopeId} SessionScopeId */
/** @typedef {import('../../session-stats.ts').SessionProjectRow} SessionProjectRow */
/** @typedef {import('../../session-stats.ts').SessionModelRow} SessionModelRow */

/** @type {readonly (readonly [SessionScopeId, string, string])[]} */
const SESSION_TIME_META = [
	["today", "today", "sessions active today"],
	["week", "7 days", "sessions active in the last 7 days"],
	["month", "30 days", "sessions active in the last 30 days"],
	["allTime", "all time", "all recorded sessions"],
];

/** @type {readonly (readonly [SessionScopeId, string, string])[]} */
const SESSION_COUNT_META = [
	["last7", "last 7 sessions", "last 7 sessions"],
	["last30", "last 30 sessions", "last 30 sessions"],
	["last90", "last 90 sessions", "last 90 sessions"],
];

/** @type {Map<string, { label: string; note: string }>} */
const SESSION_SCOPE_META = new Map(
	[...SESSION_TIME_META, ...SESSION_COUNT_META].map(([key, label, note]) => /** @type {[string, { label: string; note: string }]} */ ([key, { label, note }])),
);

/** @param {unknown} value */
const fmtSpan = (value) => {
	const total = Math.max(0, Math.floor(num(value) / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
	const days = Math.floor(hours / 24);
	return `${days}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
};

/** @returns {SessionScopeStats | null} */
const getSessionScope = () => {
	const review = state?.sessions;
	return review?.scopes?.[activeSessionScope] ?? null;
};

/** @param {number} total @param {number} count @param {(value: number) => string} format */
const averageText = (total, count, format) => (count > 0 ? format(total / count) : "—");

/**
 * @param {HTMLElement} box
 * @param {readonly (readonly [SessionScopeId, string, string])[]} metas
 */
const ensureScopeCards = (box, metas) => {
	const existing = box.querySelectorAll(":scope > .period");
	if (existing.length === metas.length) return;
	box.textContent = "";
	for (const [key, label] of metas) {
		const btn = el("button", "period");
		btn.type = "button";
		btn.dataset.scope = key;
		btn.append(el("span", "p-label", label));
		const row = el("div", "p-row");
		row.append(el("span", "p-value", "0"), el("span", "p-cost", ""));
		btn.append(row, el("span", "p-meta", "0 tokens"));
		btn.addEventListener("click", () => {
			if (activeSessionScope === key) return;
			activeSessionScope = key;
			showAllSessionTools = false;
			updateScopeCards();
			const periodsBox = $("session-periods");
			const countsBox = $("session-counts");
			syncInk(periodsBox, periodsBox.querySelector('.period[data-active="true"]'), true);
			syncInk(countsBox, countsBox.querySelector('.period[data-active="true"]'), true);
			renderSessionScope();
			renderSessionTools();
			renderSessionBreakdown();
		});
		box.append(btn);
	}
};

const updateScopeCards = () => {
	/** @param {HTMLElement} box @param {readonly (readonly [SessionScopeId, string, string])[]} metas */
	const paint = (box, metas) => {
		for (const [key] of metas) {
			const btn = box.querySelector(`.period[data-scope="${key}"]`);
			if (!(btn instanceof HTMLElement)) continue;
			const scope = state?.sessions?.scopes?.[key];
			btn.dataset.active = String(key === activeSessionScope);
			const value = btn.querySelector(".p-value");
			const valueOptions = full(scope?.sessions ?? 0);
			if (value instanceof HTMLElement) {
				value.textContent = valueOptions;
				value.title = `${valueOptions} sessions`;
			}
			const costNode = btn.querySelector(".p-cost");
			const totalCost = num(scope?.totals?.cost);
			if (costNode instanceof HTMLElement) {
				costNode.textContent = totalCost > 0 ? cost(totalCost) : "";
				costNode.hidden = !(totalCost > 0);
			}
			const meta = btn.querySelector(".p-meta");
			if (meta instanceof HTMLElement) {
				const tokens = compact(scope?.totals?.total ?? 0);
				meta.textContent = `${tokens} tokens · ${full(scope?.totals?.messages ?? 0)} turns`;
			}
		}
	};
	paint($("session-periods"), SESSION_TIME_META);
	paint($("session-counts"), SESSION_COUNT_META);
};

const renderSessionScope = () => {
	const scope = getSessionScope();
	const meta = SESSION_SCOPE_META.get(activeSessionScope) || { label: activeSessionScope, note: activeSessionScope };
	const sessions = num(scope?.sessions);
	const totals = scope?.totals;
	const tokens = num(totals?.total);
	const costValue = num(totals?.cost);
	const toolCalls = num(scope?.toolCalls);
	const toolErrors = num(scope?.toolErrors);

	$("session-hero-count").textContent = full(sessions);
	$("session-hero-cost").textContent = sessions > 0 ? cost(costValue) : "—";
	$("session-hero-sub").textContent = `${full(totals?.messages ?? 0)} turns · ${full(toolCalls)} tool calls · ${full(num(scope?.userMessages))} prompts`;
	$("session-hero-tokens").textContent = `${compact(tokens)} tokens · ${cents(costValue)}`;
	$("session-shape-note").textContent = meta.label;

	const records = $("session-records");
	records.textContent = "";
	const errorRate = toolCalls > 0 ? (toolErrors / toolCalls) * 100 : 0;
	const errorText = errorRate === 0 ? "0%" : errorRate < 0.1 ? `${errorRate.toFixed(2)}%` : `${errorRate.toFixed(1)}%`;
	const promptTokens = num(totals?.input) + num(totals?.cacheRead) + num(totals?.cacheWrite);
	const cacheRate = promptTokens > 0 ? (num(totals?.cacheRead) / promptTokens) * 100 : 0;
	const prompts = num(scope?.userMessages);
	const autonomy = prompts > 0 ? `${(num(totals?.messages) / prompts).toFixed(1)}×` : "—";
	const peaks = scope?.records;
	const heaviest = peaks?.heaviest;
	const longest = peaks?.longest;
	const tooliest = peaks?.tooliest;
	/** @type {{ label: string; val: string; sub: string; tone?: string }[]} */
	const items = [
		{
			label: "avg tokens",
			val: averageText(tokens, sessions, (value) => compact(value)),
			sub: `${compact(tokens)} across ${full(sessions)}`,
		},
		{
			label: "avg cost",
			val: averageText(costValue, sessions, (value) => cost(value)),
			sub: `${cost(costValue)} total`,
		},
		{
			label: "avg turns",
			val: averageText(num(totals?.messages), sessions, (value) => value.toFixed(1)),
			sub: `${full(totals?.messages ?? 0)} turns`,
		},
		{
			label: "avg tools",
			val: averageText(toolCalls, sessions, (value) => value.toFixed(1)),
			sub: `${full(toolCalls)} calls`,
		},
		{
			label: "cache hit",
			val: promptTokens > 0 ? `${Math.round(cacheRate)}%` : "—",
			sub: `${compact(totals?.cacheRead ?? 0)} reused`,
		},
		{
			label: "autonomy",
			val: autonomy,
			sub: `${full(scope?.longestRun ?? 0)} max run`,
		},
		{
			label: "tool errors",
			val: errorText,
			sub: `${full(toolErrors)} of ${full(toolCalls)} calls`,
			tone: toolErrors > 0 ? "warn" : "",
		},
		{
			label: "tool time",
			val: fmtSpan(scope?.toolDurationMs ?? 0),
			sub: `${fmtSpan(scope?.assistantMs ?? 0)} model`,
		},
		{
			label: "heaviest session",
			val: heaviest ? compact(heaviest.total) : "—",
			sub: heaviest ? `${heaviest.label} · ${heaviest.date}` : "no sessions yet",
		},
		{
			label: "longest session",
			val: longest ? fmtSpan(longest.durationMs) : "—",
			sub: longest ? `${longest.label} · ${longest.date}` : "no sessions yet",
		},
		{
			label: "most tools",
			val: tooliest ? full(tooliest.toolCalls) : "—",
			sub: tooliest ? `${tooliest.label} · ${tooliest.date}` : "no sessions yet",
		},
		{
			label: "peak context",
			val: num(scope?.peakContext) > 0 ? compact(scope?.peakContext) : "—",
			sub: (scope?.compactions ?? 0) > 0 ? `${full(scope?.compactions)} context events` : "largest prompt",
		},
	];
	for (const item of items) {
		const node = el("div", "rec");
		node.append(
			el("span", "rec-label", item.label),
			el("span", `rec-val${item.tone ? ` ${item.tone}` : ""}`, item.val),
			el("span", "rec-sub", item.sub),
		);
		records.append(node);
	}
	renderSessionTime(scope);
};

/** @param {SessionScopeStats | null | undefined} scope */
const renderSessionTime = (scope) => {
	const box = $("session-time");
	box.textContent = "";
	const sessions = num(scope?.sessions);
	const head = el("div", "tl-head");
	head.append(
		el("span", "mini-label", "wall time"),
		el("span", "breakdown-count", sessions > 0 ? `${fmtSpan(scope?.activeMs ?? 0)} span across ${full(sessions)} sessions` : "no sessions in scope"),
	);
	box.append(head);
	if (sessions <= 0) {
		box.append(el("div", "tl-empty", "no activity in this scope"));
		return;
	}
	const activeMs = num(scope?.activeMs);
	const modelMs = num(scope?.assistantMs);
	const toolsMs = num(scope?.toolDurationMs);
	const otherMs = Math.max(0, activeMs - modelMs - toolsMs);
	const totalMs = Math.max(1, activeMs, modelMs + toolsMs);
	/** @type {readonly (readonly [string, string, number])[]} */
	const parts = [
		["model", "model", modelMs],
		["tools", "tools", toolsMs],
		["other", "unattributed", otherMs],
	];
	const bar = el("div", "tl-bar");
	const legend = el("div", "tl-legend");
	for (const [kind, label, value] of parts) {
		const pct = (value / totalMs) * 100;
		const seg = el("span", "tl-seg");
		seg.dataset.kind = kind;
		seg.style.width = `${pct.toFixed(2)}%`;
		seg.title = `${label}: ${fmtSpan(value)} (${pct.toFixed(1)}%)`;
		bar.append(seg);
		const item = el("span", "", `${label} ${fmtSpan(value)} · ${pct >= 10 || pct === 0 ? Math.round(pct) : pct.toFixed(1)}%`);
		item.title = `${label}: ${fmtSpan(value)}`;
		legend.append(item);
	}
	box.append(bar, legend);
};

const renderSessionTools = () => {
	const scope = getSessionScope();
	const list = scope?.tools || [];
	const body = $("session-tools");
	const scopeLabel = (SESSION_SCOPE_META.get(activeSessionScope) || { label: activeSessionScope }).label;
	const totalCalls = num(scope?.toolCalls);
	const maxCalls = Math.max(1, ...list.map((item) => num(item.calls)));
	$("session-tools-count").textContent = list.length
		? `${full(list.length)} ${list.length === 1 ? "tool" : "tools"} · ${full(totalCalls)} calls · ${scopeLabel}`
		: `${scopeLabel} · no tool calls`;
	body.replaceChildren();
	if (!list.length) {
		const row = el("tr");
		row.dataset.empty = "1";
		const cell = el("td", "more", `no tool calls in ${scopeLabel}`);
		cell.colSpan = 6;
		row.append(cell);
		body.append(row);
		$("session-tools-toggle").hidden = true;
		$("session-tools-more").textContent = "";
		return;
	}
	const visible = list.slice(0, showAllSessionTools ? list.length : 10);
	for (const item of visible) {
		const row = el("tr");
		row.dataset.tool = item.tool;
		const nameCell = el("td", "model");
		const meter = el("div", "model-meter");
		const fill = el("span", "model-fill");
		fill.style.transform = `scaleX(${Math.max(0.02, num(item.calls) / maxCalls).toFixed(5)})`;
		meter.append(fill);
		nameCell.append(el("div", "model-name", item.tool), meter);
		const share = totalCalls > 0 ? `${Math.round((num(item.calls) / totalCalls) * 100)}%` : "0%";
		const average = num(item.calls) > 0 ? fmtSpan(num(item.durationMs) / num(item.calls)) : "—";
		const errorsCell = el("td", `n pct${num(item.errors) > 0 ? " err" : ""}`, full(item.errors));
		row.append(
			nameCell,
			el("td", "n pct", share),
			el("td", "n", full(item.calls)),
			errorsCell,
			el("td", "n pct", average),
			el("td", "n", fmtSpan(item.durationMs)),
		);
		body.append(row);
	}
	$("session-tools-toggle").hidden = list.length <= 10;
	$("session-tools-toggle").textContent = showAllSessionTools ? "show top 10" : `show all ${list.length} tools`;
	$("session-tools-more").textContent = "";
};

const renderSessionBreakdown = () => {
	const scope = getSessionScope();
	const isProjects = sessionBreakdownView === "projects";
	/** @type {(SessionProjectRow | SessionModelRow)[]} */
	const list = isProjects ? (scope?.projects || []) : (scope?.models || []);
	const scopeLabel = (SESSION_SCOPE_META.get(activeSessionScope) || { label: activeSessionScope }).label;
	const singular = isProjects ? "project" : "model";
	$("session-breakdown-note").textContent = sessionBreakdownView;
	$("session-breakdown-count").textContent = list.length
		? `${full(list.length)} ${list.length === 1 ? singular : sessionBreakdownView} · ${scopeLabel}`
		: scopeLabel;

	/** @type {readonly (readonly [string, string])[]} */
	const columns = isProjects
		? [
			["project", ""],
			["share", "n pct"],
			["sessions", "n pct"],
			["turns", "n pct"],
			["tools", "n pct"],
			["tokens", "n"],
			["cost", "n"],
		]
		: [
			["model", ""],
			["share", "n pct"],
			["sessions", "n pct"],
			["turns", "n pct"],
			["tokens", "n"],
			["cost", "n"],
		];
	const header = el("tr");
	for (const [label, className] of columns) header.append(el("th", className, label));
	$("session-breakdown-head").replaceChildren(header);

	const body = $("session-breakdown");
	body.replaceChildren();
	if (!list.length) {
		const row = el("tr");
		row.dataset.empty = "1";
		const cell = el("td", "more", `no ${sessionBreakdownView} in ${scopeLabel}`);
		cell.colSpan = columns.length;
		row.append(cell);
		body.append(row);
		return;
	}
	const totalTokens = Math.max(1, num(scope?.totals?.total));
	const maxTokens = Math.max(1, ...list.map((item) => num(item.total)));
	for (const item of list) {
		const row = el("tr");
		const nameCell = el("td", "model");
		const meter = el("div", "model-meter");
		const fill = el("span", "model-fill");
		fill.style.transform = `scaleX(${Math.max(0.02, num(item.total) / maxTokens).toFixed(5)})`;
		meter.append(fill);
		const name = "project" in item ? (item.label || item.project) : item.model;
		nameCell.append(el("div", "model-name", name), meter);
		const share = `${Math.round((num(item.total) / totalTokens) * 100)}%`;
		const cells = [
			nameCell,
			el("td", "n pct", share),
			el("td", "n pct", full(item.sessions)),
			el("td", "n pct", full(item.messages)),
		];
		if (isProjects && "toolCalls" in item) cells.push(el("td", "n pct", full(item.toolCalls)));
		cells.push(el("td", "n", compact(item.total)), el("td", "n", cost(item.cost)));
		row.append(...cells);
		body.append(row);
	}
};

/**
 * @param {PanelSessionRow} session
 * @param {HTMLElement} container
 */
const buildSessionDetail = (session, container) => {
	container.replaceChildren();
	const inner = el("div", "session-detail-inner");

	const timing = el("div", "detail-block");
	timing.append(el("span", "detail-label", "timing"));
	const pairs = el("dl", "detail-pairs");
	/** @param {string} label @param {string} value */
	const addPair = (label, value) => {
		const pair = el("div", "detail-pair");
		pair.append(el("dt", "", label), el("dd", "", value));
		pairs.append(pair);
	};
	addPair("started", `${localDateKey(new Date(session.startedAt))} ${clock(session.startedAt)}`);
	addPair("ended", `${localDateKey(new Date(session.endedAt))} ${clock(session.endedAt)}`);
	addPair("span", fmtSpan(session.durationMs));
	addPair("active days", full(session.activeDays));
	addPair("turns", full(session.totals.messages));
	addPair("prompts", full(session.userMessages));
	addPair("assistant time", fmtSpan(session.assistantMs));
	addPair("tool time", fmtSpan(session.toolDurationMs));
	addPair("tool errors", `${full(session.toolErrors)} / ${full(session.toolCalls)}`);
	addPair("unattended run", `${full(session.longestRun)} turns`);
	addPair("peak context", num(session.peakContext) > 0 ? `${compact(session.peakContext)} tokens` : "—");
	addPair("context events", full(session.compactions));
	const promptTokens = num(session.totals.input) + num(session.totals.cacheRead) + num(session.totals.cacheWrite);
	if (promptTokens > 0) addPair("cache hit", `${Math.round((num(session.totals.cacheRead) / promptTokens) * 100)}%`);
	if (num(session.assistantMs) > 0) {
		const rate = num(session.totals.total) / (num(session.assistantMs) / 60_000);
		addPair("model rate", `${compact(rate)} tok/min`);
	}
	timing.append(pairs);
	inner.append(timing);

	const ledger = el("div", "detail-block");
	ledger.append(el("span", "detail-label", "tokens"));
	const head = el("div", "detail-token-head");
	head.append(
		el("span", "detail-token-total", compact(session.totals.total)),
		el("span", "detail-token-unit", "tokens"),
		el("span", "detail-token-cost", cost(session.totals.cost)),
	);
	ledger.append(head);
	const mix = el("div", "detail-mix");
	const legend = el("div", "detail-mix-legend");
	/** @type {readonly (readonly [string, "cacheRead" | "input" | "output" | "cacheWrite" | "reasoning", string])[]} */
	const buckets = [
		["cache read", "cacheRead", "var(--mix-cache)"],
		["input", "input", "var(--mix-input)"],
		["output", "output", "var(--mix-output)"],
		["cache write", "cacheWrite", "var(--mix-write)"],
		["reasoning", "reasoning", "var(--mix-reason)"],
	];
	const totalMix = buckets.reduce((sum, [, key]) => sum + num(session.totals[key]), 0);
	for (const [label, key, color] of buckets) {
		const value = num(session.totals[key]);
		const pct = totalMix > 0 ? (value / totalMix) * 100 : 0;
		const pctText = pct >= 10 || pct === 0 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
		const seg = el("span", "detail-mix-seg");
		seg.style.width = `${pct.toFixed(2)}%`;
		seg.style.background = color;
		seg.title = `${label}: ${full(value)} tokens`;
		mix.append(seg);
		const item = el("span", "", `${label} ${pctText}`);
		item.title = `${full(value)} tokens`;
		legend.append(item);
	}
	ledger.append(mix, legend);
	const sessionStops = session.stops;
	if (sessionStops?.length) {
		const stops = el("div", "detail-stops");
		for (const stop of sessionStops) {
			const chip = el("span", "stop-chip", `${stop.reason} ${full(stop.count)}`);
			if (stop.reason === "error" || stop.reason === "aborted") chip.dataset.tone = "warn";
			stops.append(chip);
		}
		ledger.append(stops);
	}
	inner.append(ledger);

	const toolsBlock = el("div", "detail-block full");
	toolsBlock.append(el("span", "detail-label", `tools · ${full(session.toolCalls)} calls · ${full(session.toolErrors)} errors`));
	const sessionTools = session.tools;
	if (sessionTools?.length) {
		const grid = el("div", "detail-tools");
		for (const tool of sessionTools) {
			const row = el("div", "detail-row");
			row.title = `${tool.tool}: ${full(tool.calls)} calls, ${full(tool.errors)} errors, ${fmtSpan(tool.durationMs)}`;
			row.append(
				el("b", "", tool.tool),
				el("span", "", `${full(tool.calls)}×`),
				el("span", "", tool.errors > 0 ? `${full(tool.errors)} err` : "—"),
				el("span", "", fmtSpan(tool.durationMs)),
			);
			grid.append(row);
		}
		toolsBlock.append(grid);
	} else {
		toolsBlock.append(el("div", "detail-empty", "no tool calls in this session"));
	}
	inner.append(toolsBlock);

	const modelsBlock = el("div", "detail-block full");
	modelsBlock.append(el("span", "detail-label", "models"));
	const sessionModels = session.models;
	if (sessionModels?.length) {
		const grid = el("div", "detail-models");
		for (const model of sessionModels) {
			const row = el("div", "detail-row");
			row.title = `${model.model}: ${full(model.messages)} turns, ${full(model.total)} tokens, ${cost(model.cost)}`;
			row.append(
				el("b", "", model.model),
				el("span", "", `${full(model.messages)}t`),
				el("span", "", compact(model.total)),
				el("span", "", cost(model.cost)),
			);
			grid.append(row);
		}
		modelsBlock.append(grid);
	} else {
		modelsBlock.append(el("div", "detail-empty", "no model usage recorded"));
	}
	inner.append(modelsBlock);

	container.append(inner);
};

const renderSessionList = () => {
	const list = state?.sessions?.recent || [];
	const box = $("session-list");
	box.replaceChildren();
	const totalSessions = num(state?.sessions?.scopes?.allTime?.sessions);
	$("session-list-count").textContent = list.length
		? `${full(list.length)} of ${full(totalSessions)} sessions`
		: "no sessions yet";
	if (!list.length) {
		box.append(el("div", "session-empty", "no sessions recorded"));
		return;
	}
	const head = el("div", "session-list-head");
	head.append(
		el("span", "sr-idx", "#"),
		el("span", "sr-date", "when"),
		el("span", "sr-project", "project"),
		el("span", "sr-model", "model"),
		el("span", "sr-num", "span"),
		el("span", "sr-num", "turns"),
		el("span", "sr-num", "tools"),
		el("span", "sr-num", "tokens"),
		el("span", "sr-num", "cost"),
	);
	box.append(head);

	/** @type {{ id: string; row: HTMLButtonElement; detail: HTMLElement; session: PanelSessionRow; built: boolean }[]} */
	const entries = [];
	let foundExpanded = false;
	for (let index = 0; index < list.length; index++) {
		const session = list[index];
		if (!session) continue;
		const entry = el("div", "session-entry");
		const row = el("button", "session-row");
		row.type = "button";
		row.setAttribute("aria-expanded", String(expandedSessionId === session.id));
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
		const detail = el("div", "session-detail");
		detail.hidden = true;
		const record = { id: session.id, row, detail, session, built: false };
		row.addEventListener("click", () => {
			const opening = expandedSessionId !== session.id;
			expandedSessionId = opening ? session.id : "";
			for (const other of entries) {
				const active = opening && other === record;
				other.row.setAttribute("aria-expanded", String(active));
				other.detail.hidden = !active;
				if (active && !other.built) {
					buildSessionDetail(other.session, other.detail);
					other.built = true;
				}
			}
		});
		entry.append(row, detail);
		box.append(entry);
		entries.push(record);
		if (expandedSessionId === session.id) {
			foundExpanded = true;
			row.setAttribute("aria-expanded", "true");
			detail.hidden = false;
			buildSessionDetail(session, detail);
			record.built = true;
		}
	}
	if (!foundExpanded && expandedSessionId) expandedSessionId = "";
};

export const renderSessions = () => {
	const review = state?.sessions;
	if (!review) return;
	ensureScopeCards($("session-periods"), SESSION_TIME_META);
	ensureScopeCards($("session-counts"), SESSION_COUNT_META);
	updateScopeCards();
	renderSessionScope();
	renderSessionTools();
	renderSessionBreakdown();
	renderSessionList();
	const total = num(review.scopes?.allTime?.sessions);
	$("session-cf").textContent = `${full(total)} sessions scanned`;
	$("session-cf-meta").textContent = `updated ${clock(state?.stats?.updatedAt || Date.now())}`;
};
