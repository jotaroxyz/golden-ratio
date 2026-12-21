// @ts-check
/** @import { Elements, ElementId, FlexEnv, Store, BreakdownColumn, DashboardPage } from "./client.js" */
import { cents, compact, cost, full, grouped, num, substituteTemplate } from "./format.js";
import { periodDefinition, sharePercent } from "./metrics.js";

/** @typedef {{ kind?: string; color?: string; width: string; segTitle: string; text: string; title: string }} SegmentItem */

const breakdownColumns = /** @type {readonly BreakdownColumn[]} */ ([
	{ label: "share", className: "n pct", text: (item, total) => `${sharePercent(item.total, total)}%` },
	{ label: "sessions", className: "n pct", text: (item) => full(item.sessions ?? 0) },
	{ label: "turns", className: "n pct", text: (item) => full(item.messages) },
	{ label: "tools", className: "n pct", text: (item) => full(item.toolCalls ?? 0) },
	{ label: "tokens", className: "n", text: (item) => compact(item.total) },
	{ label: "cost", className: "n", text: (item) => cost(item.cost) },
]);

/** Builds the dashboard DOM once and exposes shared builders plus page helpers.
 * @param {FlexEnv} env @param {Store} store */
export function createUi(env, store) {
	const doc = env.document;
	/** @template {keyof Elements} Id @param {Id} id @returns {Elements[Id]} */
	const $ = (id) => /** @type {Elements[Id]} */ (doc.getElementById(id));
	/** @type {readonly { id: ElementId; section: "presence" | "widget"; key: string }[]} */
	const editableSpecs = [
		{ id: "enabled", section: "presence", key: "enabled" },
		{ id: "clientId", section: "presence", key: "clientId" },
		{ id: "details", section: "presence", key: "details" },
		{ id: "state", section: "presence", key: "state" },
		{ id: "showElapsed", section: "presence", key: "showElapsed" },
		{ id: "updateIntervalSec", section: "presence", key: "updateIntervalSec" },
		{ id: "largeImage", section: "presence", key: "largeImage" },
		{ id: "largeText", section: "presence", key: "largeText" },
		{ id: "smallImage", section: "presence", key: "smallImage" },
		{ id: "smallText", section: "presence", key: "smallText" },
		{ id: "btn1Label", section: "presence", key: "buttons" },
		{ id: "btn1Url", section: "presence", key: "buttons" },
		{ id: "btn2Label", section: "presence", key: "buttons" },
		{ id: "btn2Url", section: "presence", key: "buttons" },
		{ id: "widget-enabled", section: "widget", key: "enabled" },
		{ id: "widget-port", section: "widget", key: "port" },
		{ id: "widget-key", section: "widget", key: "key" },
	];
	const editables = editableSpecs.map((entry) => ({
		...entry,
		element: /** @type {HTMLInputElement | HTMLTextAreaElement} */ ($(entry.id)),
		dirtyKey: `${entry.section}.${entry.key}`,
	}));
	const fields = editables.map((entry) => entry.element);
	/** @param {Element | null} target */
	const fieldOf = (target) => editables.find((entry) => entry.element === target);
	const targetIds = /** @type {const} */ (["details", "state", "largeImage", "largeText", "smallImage", "smallText", "btn1Label", "btn1Url", "btn2Label", "btn2Url"]);
	const targets = targetIds.map((id) => $(id));
	/** @param {string} name @returns {HTMLInputElement[]} */
	const radiosNamed = (name) => /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll(`input[name="${name}"]`)]);
	const [radios, sourceRadios, chartTypeRadios] = [radiosNamed("activityType"), radiosNamed("source"), radiosNamed("chartType")];
	const [breakdownRadios, sessionBreakdownRadios] = [radiosNamed("breakdownView"), radiosNamed("sessionBreakdown")];
	const pageTabsNav = /** @type {HTMLElement | null} */ (doc.querySelector(".page-tabs"));
	let pageTabs = /** @type {HTMLButtonElement[]} */ ([]);
	let pageViews = /** @type {HTMLElement[]} */ ([]);
	let pages = /** @type {DashboardPage[]} */ ([]);
	const reducedMotion = env.window.matchMedia("(prefers-reduced-motion: reduce)");
	for (const radio of chartTypeRadios) radio.checked = radio.value === store.chartType;
	store.lastTarget = $("details");

	/** @template {keyof HTMLElementTagNameMap} Tag @param {Tag} tag @param {string} [className] @param {string | number} [text] @returns {HTMLElementTagNameMap[Tag]} */
	const el = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = String(text);
		return node;
	};
	/** @param {ParentNode} parent @param {string} selector @returns {HTMLElement} */
	const node = (parent, selector) => {
		const found = parent.querySelector(selector);
		if (!found) throw new Error(`missing element: ${selector}`);
		return /** @type {HTMLElement} */ (found);
	};

	/** @param {string} [name] @param {string} [initial] */
	const meterCell = (name, initial = "scaleX(0)") => {
		const [cell, nameNode, fill, meter] = [el("td", "model"), el("div", "model-name", name), el("span", "model-fill"), el("div", "model-meter")];
		fill.style.transform = initial;
		meter.append(fill);
		cell.append(nameNode, meter);
		return { cell, name: nameNode, fill };
	};
	/** @param {string} text @param {number} colspan */
	const emptyRow = (text, colspan) => {
		const row = el("tr");
		row.dataset.empty = "1";
		row.append(Object.assign(el("td", "more", text), { colSpan: colspan }));
		return row;
	};
	/** @param {readonly { label: string; className: string }[]} cells */
	const headerRow = (cells) => {
		const row = el("tr");
		for (const { label, className } of cells) row.append(el("th", className, label));
		return row;
	};

	/** @param {HTMLElement} box @param {readonly { label: string; val: string; sub: string; tone?: string }[]} items */
	const recCards = (box, items) => {
		box.replaceChildren(...items.map(({ label, val, sub, tone }) => {
			const card = el("div", "rec");
			card.append(el("span", "rec-label", label), el("span", `rec-val${tone ? ` ${tone}` : ""}`, val), el("span", "rec-sub", sub));
			return card;
		}));
	};

	/**
	 * @template {string} K
	 * @param {"period" | "scope"} datasetKey @param {K} key @param {string} label @param {string} meta
	 * @param {(btn: HTMLButtonElement, key: K) => void} onSelect
	 */
	const periodCard = (datasetKey, key, label, meta, onSelect) => {
		const [btn, row] = [Object.assign(el("button", "period"), { type: "button" }), el("div", "p-row")];
		row.append(el("span", "p-value", "0"), el("span", "p-cost", ""));
		btn.append(el("span", "p-label", label), row, el("span", "p-meta", meta));
		btn.dataset[datasetKey] = key;
		btn.addEventListener("click", () => onSelect(btn, key));
		return btn;
	};
	/** @param {HTMLElement} btn @param {{ active: boolean; value: string; title: string; cost: string | null; meta: string }} state */
	const paintPeriod = (btn, { active, value, title, cost: costText, meta }) => {
		btn.dataset.active = String(active);
		Object.assign(node(btn, ".p-value"), { textContent: value, title });
		Object.assign(node(btn, ".p-cost"), { textContent: costText ?? "", hidden: costText == null });
		node(btn, ".p-meta").textContent = meta;
	};

	/** @param {HTMLElement} bar @param {HTMLElement} legend @param {string} segClass @param {readonly SegmentItem[]} items */
	const segmentLegend = (bar, legend, segClass, items) => {
		for (const item of items) {
			const seg = Object.assign(el("span", segClass), { title: item.segTitle });
			const note = Object.assign(el("span", "", item.text), { title: item.title });
			if (item.kind) seg.dataset.kind = item.kind;
			Object.assign(seg.style, { background: item.color || "", width: item.width });
			bar.append(seg);
			legend.append(note);
		}
	};

	/** @param {Element | null} container @param {Element | null} target @param {boolean} [animate] */
	const syncInk = (container, target, animate = true) => {
		if (!container) return;
		let ink = /** @type {HTMLElement | null} */ (container.querySelector(":scope > .slide-ink"));
		if (!ink) {
			ink = el("span", "slide-ink");
			ink.setAttribute("aria-hidden", "true");
			container.append(ink);
		}
		if (!target) return void (ink.style.opacity = "0");
		const [cRect, tRect] = [container.getBoundingClientRect(), target.getBoundingClientRect()];
		if (cRect.width === 0 || tRect.width === 0) return;
		const nextTransform = `translate3d(${(tRect.left - cRect.left).toFixed(2)}px, ${(tRect.bottom - cRect.top - 1).toFixed(2)}px, 0) scaleX(${tRect.width.toFixed(2)})`;
		if (ink.style.transform === nextTransform && ink.style.opacity === "1") return;
		const shouldAnimate = animate && !reducedMotion.matches && ink.classList.contains("ready");
		if (!shouldAnimate) ink.classList.remove("ready");
		Object.assign(ink.style, { opacity: "1", transform: nextTransform });
		if (!shouldAnimate) flush(ink, "ready");
	};
	/** @param {Element | null} seg @param {boolean} [animate] */
	const syncSegInk = (seg, animate = true) => {
		if (!seg) return;
		const checked = seg.querySelector("input:checked");
		syncInk(seg, checked ? checked.closest("label") : null, animate);
	};

	/** @param {boolean} [animate] */
	const syncAllInks = (animate = false) => {
		syncInk(pageTabsNav, pageTabs.find((tab) => Number(tab.dataset.pageTab) === store.currentPage) ?? null, animate);
		for (const box of [$("periods"), $("session-periods"), $("session-counts")]) if (box) syncInk(box, box.querySelector('.period[data-active="true"]'), animate);
		for (const seg of doc.querySelectorAll(".seg")) syncSegInk(seg, animate);
	};

	/** Forces a style flush before adding the class that enables transitions. @param {HTMLElement} target @param {string} cls */
	const flush = (target, cls) => {
		void target.offsetWidth;
		target.classList.add(cls);
	};

	/** @param {readonly HTMLInputElement[]} list @param {(radio: HTMLInputElement) => void} handler */
	const onRadios = (list, handler) => {
		for (const radio of list) radio.addEventListener("change", () => handler(radio));
	};
	/** @param {readonly HTMLInputElement[]} list @param {(radio: HTMLInputElement) => void} handler */
	const onSeg = (list, handler) => onRadios(list, (radio) => {
		if (!radio.checked) return;
		syncSegInk(radio.closest(".seg"), true);
		handler(radio);
	});

	/** @param {"nav-prev" | "nav-next"} id @param {{ label: string; title: string } | undefined} page */
	const updateEdgeNav = (id, page) => {
		const button = $(id);
		button.disabled = !page;
		button.setAttribute("aria-hidden", String(!page));
		if (page) {
			button.title = page.title;
			button.setAttribute("aria-label", `Go to ${page.title.toLowerCase()}`);
			const label = button.querySelector(".edge-label");
			if (label) label.textContent = page.label;
		}
	};

	/** @param {number} index @param {boolean} animate */
	const applyPage = (index, animate) => {
		store.currentPage = Math.max(0, Math.min(Math.max(0, pages.length - 1), Number(index) || 0));
		const pagesBox = $("pages");
		if (animate) pagesBox.classList.add("ready");
		pagesBox.dataset.page = String(store.currentPage);
		pagesBox.style.transform = `translateX(-${store.currentPage * 100}%)`;
		updateEdgeNav("nav-prev", pages[store.currentPage - 1]);
		updateEdgeNav("nav-next", pages[store.currentPage + 1]);
		for (const [idx, view] of pageViews.entries()) {
			view.inert = idx !== store.currentPage;
			view.setAttribute("aria-hidden", String(idx !== store.currentPage));
		}
		for (const tab of pageTabs) tab.setAttribute("aria-selected", String(Number(tab.dataset.pageTab) === store.currentPage));
		syncInk(pageTabsNav, pageTabs[store.currentPage] ?? null, animate);
		const hash = animate ? pages[store.currentPage]?.hash : "";
		if (hash && env.location.hash !== hash) env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${hash}`);
	};
	/** @param {DashboardPage[]} list */
	const configurePages = (list) => {
		pages = list;
		pageTabs = [];
		pageViews = [];
		pageTabsNav?.replaceChildren();
		list.forEach((page, index) => {
			const tab = el("button", "page-tab");
			tab.type = "button";
			const view = doc.getElementById(page.viewId);
			tab.dataset.pageTab = String(index);
			tab.setAttribute("aria-selected", "false");
			tab.append(el("span", "tab-num", String(index + 1).padStart(2, "0")), el("span", "", page.label));
			tab.addEventListener("click", () => applyPage(index, true));
			pageTabsNav?.append(tab);
			pageTabs.push(tab);
			if (!view) throw new Error(`missing page view: ${page.viewId}`);
			pageViews.push(/** @type {HTMLElement} */ (view));
		});
		store.currentPage = Math.max(0, list.findIndex((page) => page.hash === env.location.hash));
	};

	/** @param {string} kind @param {string} message */
	const setBar = (kind, message) => {
		const [bar, status] = [$("savebar"), $("save-status")];
		const visible = kind !== "hidden";
		const dirtyState = kind === "dirty" || (kind === "error" && store.dirty);
		Object.assign(bar.dataset, { visible: String(visible), dirty: String(dirtyState) });
		bar.setAttribute("aria-hidden", String(!visible));
		Object.assign(status, { textContent: message, className: `save-status${kind === "error" ? " bad" : ""}` });
		env.clearTimeout(store.hideTimer);
		store.hideTimer = undefined;
	};
	/** @param {string} [dirtyKey] */
	const edit = (dirtyKey) => {
		store.editGeneration++;
		if (dirtyKey) store.dirtyFields.set(dirtyKey, store.editGeneration);
		store.dirty = true;
		setBar("dirty", "unsaved changes");
	};

	/** @param {unknown} template @param {number} [maxLen] */
	const substitute = (template, maxLen = 128) => substituteTemplate(template, store.panel?.vars, maxLen);

	/** @param {boolean} [animate] */
	const updateHero = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		const entry = periodDefinition(store.activePeriod);
		const totals = stats.periods[entry.key] || stats.periods.allTime;
		const [toTokens, toCost] = [num(totals.total), Number(totals.cost) || 0];
		const anim = store.heroAnim;
		$("hero-tokens").title = `${full(toTokens)} tokens`;
		$("hero-full").textContent = `${grouped(toTokens)} tokens ${entry.description}`;

		/** @param {boolean} [empty] */ const renderHero = (empty = false) => {
			$("hero-tokens").textContent = compact(anim.tokens);
			$("hero-cost").textContent = empty ? "—" : cost(anim.cost);
			$("hero-cents").textContent = `${entry.description} cents ${cents(empty ? 0 : anim.cost)}`;
		};

		const setFinal = () => {
			Object.assign(anim, { raf: 0, tokens: toTokens, cost: toCost, initialized: true });
			renderHero(toTokens === 0);
		};

		if (anim.raf) env.cancelAnimationFrame(anim.raf);
		if (!animate || !anim.initialized || reducedMotion.matches || (anim.tokens === toTokens && anim.cost === toCost)) return void setFinal();

		const [fromTokens, fromCost, start] = [anim.tokens, anim.cost, env.performance.now()];

		/** @param {number} now */ const tick = (now) => {
			const t = (now - start) / 260;
			if (t >= 1) return void setFinal();
			const ease = 1 - Math.pow(1 - t, 4);
			Object.assign(anim, { tokens: fromTokens + (toTokens - fromTokens) * ease, cost: fromCost + (toCost - fromCost) * ease });
			renderHero();
			anim.raf = env.requestAnimationFrame(tick);
		};
		anim.raf = env.requestAnimationFrame(tick);
	};

	return {
		$, el, node, fields, fieldOf, editables, targets, radios, sourceRadios, chartTypeRadios, breakdownRadios, sessionBreakdownRadios, reducedMotion, breakdownColumns,
		meterCell, emptyRow, headerRow, recCards, periodCard, paintPeriod, segmentLegend, syncInk, syncSegInk, syncAllInks, applyPage, configurePages,
		setBar, edit, substitute, updateHero, flush, onRadios, onSeg,
	};
}
