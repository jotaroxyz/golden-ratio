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
		{ id: "sessionSwitchIntervalSec", section: "presence", key: "sessionSwitchIntervalSec" },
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
	/** @type {(index: number) => void} */
	let onPageActivate = () => {};
	/** @type {((index: number) => void)[]} */
	const pageChangeListeners = [];
	/** @param {(index: number) => void} listener */
	const onPageChange = (listener) => { pageChangeListeners.push(listener); };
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

	/** @type {WeakMap<HTMLElement, { card: HTMLElement; label: HTMLElement; val: HTMLElement; sub: HTMLElement; labelText: string; valueText: string; subText: string; tone: string }[]>} */
	const recCardCache = new WeakMap();
	/** @param {HTMLElement} box @param {readonly { label: string; val: string; sub: string; tone?: string }[]} items */
	const recCards = (box, items) => {
		let entries = recCardCache.get(box);
		if (entries && entries.some((entry) => entry.card.parentElement !== box)) {
			entries = undefined;
			recCardCache.delete(box);
			box.replaceChildren();
		}
		if (!entries) {
			entries = [];
			recCardCache.set(box, entries);
		}
		while (entries.length > items.length) entries.pop()?.card.remove();
		while (entries.length < items.length) {
			const [card, label, val, sub] = [el("div", "rec"), el("span", "rec-label"), el("span", "rec-val"), el("span", "rec-sub")];
			card.append(label, val, sub);
			box.append(card);
			entries.push({ card, label, val, sub, labelText: "", valueText: "", subText: "", tone: "" });
		}
		items.forEach(({ label, val, sub, tone = "" }, index) => {
			const entry = entries[index];
			if (!entry) return;
			if (entry.labelText !== label) { entry.label.textContent = label; entry.labelText = label; }
			if (entry.valueText !== val) { entry.val.textContent = val; entry.valueText = val; }
			if (entry.tone !== tone) { entry.val.className = `rec-val${tone ? ` ${tone}` : ""}`; entry.tone = tone; }
			if (entry.subText !== sub) { entry.sub.textContent = sub; entry.subText = sub; }
		});
	};

	/** @type {WeakMap<HTMLElement, { value: HTMLElement; cost: HTMLElement; meta: HTMLElement; active?: string; valueText?: string; valueTitle?: string; costText?: string; costHidden?: boolean; metaText?: string }>} */
	const periodParts = new WeakMap();
	/**
	 * @template {string} K
	 * @param {"period" | "scope"} datasetKey @param {K} key @param {string} label @param {string} meta
	 * @param {(btn: HTMLButtonElement, key: K) => void} onSelect
	 */
	const periodCard = (datasetKey, key, label, meta, onSelect) => {
		const [btn, row] = [Object.assign(el("button", "period"), { type: "button" }), el("div", "p-row")];
		const [value, costNode, metaNode] = [el("span", "p-value", "0"), el("span", "p-cost", ""), el("span", "p-meta", meta)];
		row.append(value, costNode);
		btn.append(el("span", "p-label", label), row, metaNode);
		btn.dataset[datasetKey] = key;
		btn.addEventListener("click", () => onSelect(btn, key));
		periodParts.set(btn, { value, cost: costNode, meta: metaNode });
		return btn;
	};
	/** @param {HTMLElement} btn @param {{ active: boolean; value: string; title: string; cost: string | null; meta: string }} state */
	const paintPeriod = (btn, { active, value, title, cost: costText, meta }) => {
		const parts = periodParts.get(btn);
		if (!parts) return;
		const activeText = String(active);
		if (parts.active !== activeText) { btn.dataset.active = activeText; parts.active = activeText; }
		if (parts.valueText !== value) { parts.value.textContent = value; parts.valueText = value; }
		if (parts.valueTitle !== title) { parts.value.title = title; parts.valueTitle = title; }
		const hidden = costText == null;
		if (parts.costHidden !== hidden) { parts.cost.hidden = hidden; parts.costHidden = hidden; }
		const costValue = costText ?? "";
		if (parts.costText !== costValue) { parts.cost.textContent = costValue; parts.costText = costValue; }
		if (parts.metaText !== meta) { parts.meta.textContent = meta; parts.metaText = meta; }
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

	/** @type {WeakMap<Element, HTMLElement>} */
	const inkCache = new WeakMap();
	/** @type {WeakSet<HTMLElement>} */
	const pendingReady = new WeakSet();
	/** @param {Element} container */
	const ensureInk = (container) => {
		let ink = inkCache.get(container);
		if (!ink || ink.parentElement !== container) {
			const child = /** @type {HTMLElement | null} */ (container.querySelector(":scope > .slide-ink"));
			ink = child || el("span", "slide-ink");
			if (!ink.parentElement) {
				ink.setAttribute("aria-hidden", "true");
				container.append(ink);
			}
			inkCache.set(container, ink);
		}
		return ink;
	};
	/** @param {HTMLElement} ink */
	const armReady = (ink) => {
		if (ink.classList.contains("ready") || pendingReady.has(ink)) return;
		pendingReady.add(ink);
		env.requestAnimationFrame(() => {
			pendingReady.delete(ink);
			ink.classList.add("ready");
		});
	};
	/** @typedef {{ ink: HTMLElement; hide: true } | { ink: HTMLElement; hide: false; animate: boolean; opacity: string; transform: string }} InkPlan */
	/** @param {Element | null} container @param {Element | null} target @param {boolean} animate @returns {InkPlan | null} */
	const planInk = (container, target, animate) => {
		if (!container) return null;
		const ink = ensureInk(container);
		if (!target) return ink.style.opacity === "0" ? null : { ink, hide: true };
		const [cRect, tRect] = [container.getBoundingClientRect(), target.getBoundingClientRect()];
		if (cRect.width === 0 || tRect.width === 0) return null;
		const nextTransform = `translate3d(${(tRect.left - cRect.left).toFixed(2)}px, ${(tRect.bottom - cRect.top - 1).toFixed(2)}px, 0) scaleX(${tRect.width.toFixed(2)})`;
		if (ink.style.transform === nextTransform && ink.style.opacity === "1") return null;
		const shouldAnimate = animate && !reducedMotion.matches && ink.classList.contains("ready");
		return { ink, hide: false, animate: shouldAnimate, opacity: "1", transform: nextTransform };
	};
	/** @param {InkPlan | null} plan */
	const applyInk = (plan) => {
		if (!plan) return;
		if (plan.hide) return void (plan.ink.style.opacity = "0");
		if (!plan.animate) plan.ink.classList.remove("ready");
		Object.assign(plan.ink.style, { opacity: plan.opacity, transform: plan.transform });
		if (!plan.animate) armReady(plan.ink);
	};
	/** @param {Array<[Element | null, Element | null]>} entries @param {boolean} animate */
	const syncInks = (entries, animate) => {
		for (const [container] of entries) if (container) ensureInk(container);
		const plans = [];
		for (const [container, target] of entries) {
			const plan = planInk(container, target, animate);
			if (plan) plans.push(plan);
		}
		for (const plan of plans) applyInk(plan);
	};
	/** @param {Element | null} container @param {Element | null} target @param {boolean} [animate] */
	const syncInk = (container, target, animate = true) => syncInks([[container, target]], animate);
	/** @param {Element | null} seg @param {boolean} [animate] */
	const syncSegInk = (seg, animate = true) => {
		if (!seg) return;
		const checked = seg.querySelector("input:checked");
		syncInk(seg, checked ? checked.closest("label") : null, animate);
	};
	/** @returns {Array<[Element | null, Element | null]>} */
	const activeInkEntries = () => {
		const activeView = pageViews[store.currentPage] ?? null;
		/** @type {Array<[Element | null, Element | null]>} */
		const entries = [];
		for (const box of [$("periods"), $("session-periods"), $("session-counts")]) {
			if (!box || (activeView && !activeView.contains(box))) continue;
			entries.push([box, box.querySelector('.period[data-active="true"]')]);
		}
		if (activeView) {
			for (const seg of activeView.querySelectorAll(".seg")) {
				const checked = seg.querySelector("input:checked");
				entries.push([seg, checked ? checked.closest("label") : null]);
			}
		}
		return entries;
	};
	/** @param {boolean} [animate] */
	const syncPageInks = (animate = false) => syncInks(activeInkEntries(), animate);
	/** @param {boolean} [animate] */
	const syncAllInks = (animate = false) => {
		const entries = activeInkEntries();
		entries.unshift([pageTabsNav, pageTabs.find((tab) => Number(tab.dataset.pageTab) === store.currentPage) ?? null]);
		syncInks(entries, animate);
	};

	/** Commits pending style changes, then enables the class in a new style state. @param {HTMLElement} target @param {string} cls */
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

	const pagesBox = $("pages");
	const pageTransitionFallbackMs = (() => {
		const raw = env.getComputedStyle(doc.documentElement).getPropertyValue("--t-page").trim();
		const match = /^(\d*\.?\d+)(ms|s)$/.exec(raw);
		if (!match) return 420;
		const value = Number(match[1]);
		return Number.isFinite(value) && value > 0 ? (match[2] === "s" ? value * 1000 : value) + 50 : 420;
	})();
	let pageSettling = false;
	let pageSettleTimer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined);
	const settlePageVisibility = () => {
		pageSettling = false;
		if (pageSettleTimer !== undefined) {
			env.clearTimeout(pageSettleTimer);
			pageSettleTimer = undefined;
		}
		for (const [idx, view] of pageViews.entries()) view.style.contentVisibility = idx === store.currentPage ? "visible" : "hidden";
	};
	pagesBox.addEventListener("transitionend", (event) => {
		if (pageSettling && event.target === pagesBox) settlePageVisibility();
	});

	/** @param {number} index @param {boolean} animate */
	const applyPage = (index, animate) => {
		const previousPage = store.currentPage;
		store.currentPage = Math.max(0, Math.min(Math.max(0, pages.length - 1), Number(index) || 0));
		if (animate) pagesBox.classList.add("ready");
		pagesBox.dataset.page = String(store.currentPage);
		pagesBox.style.transform = `translateX(-${store.currentPage * 100}%)`;
		updateEdgeNav("nav-prev", pages[store.currentPage - 1]);
		updateEdgeNav("nav-next", pages[store.currentPage + 1]);
		for (const [idx, view] of pageViews.entries()) {
			const active = idx === store.currentPage;
			view.inert = !active;
			view.setAttribute("aria-hidden", String(!active));
		}
		const sliding = animate && !reducedMotion.matches && (previousPage !== store.currentPage || pageSettling);
		if (sliding) {
			if (pageSettleTimer !== undefined) env.clearTimeout(pageSettleTimer);
			pageSettling = true;
			for (const view of pageViews) view.style.contentVisibility = "visible";
			pageSettleTimer = env.setTimeout(settlePageVisibility, pageTransitionFallbackMs);
		} else {
			settlePageVisibility();
		}
		for (const tab of pageTabs) {
			if (Number(tab.dataset.pageTab) === store.currentPage) tab.setAttribute("aria-current", "page");
			else if (typeof tab.removeAttribute === "function") tab.removeAttribute("aria-current");
			else tab.setAttribute("aria-current", "false");
		}
		if (store.initialLoaded) onPageActivate(store.currentPage);
		for (const listener of pageChangeListeners) listener(store.currentPage);
		syncInk(pageTabsNav, pageTabs[store.currentPage] ?? null, animate);
		syncPageInks(false);
		const hash = animate ? pages[store.currentPage]?.hash : "";
		if (hash && env.location.hash !== hash) env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${hash}`);
	};

	/** @param {import("./client.js").PanelState | null} panel */
	const renderChrome = (panel) => {
		const presence = panel?.presence;
		const status = presence?.status || "off";
		const pill = $("presence-pill");
		const pillClass = `pill ${status}`;
		if (pill.className !== pillClass) pill.className = pillClass;
		const title = presence?.error || "";
		if (pill.title !== title) pill.title = title;
		const statusText = `presence ${status}`;
		if ($("presence-text").textContent !== statusText) $("presence-text").textContent = statusText;
		const error = presence?.error || "";
		if ($("presence-error").textContent !== error) $("presence-error").textContent = error;
		const reconnectable = panel?.presence?.local === true && status !== "off";
		const visibility = reconnectable ? "" : "hidden";
		if ($("reconnect").style.visibility !== visibility) $("reconnect").style.visibility = visibility;
	};
	/** @param {DashboardPage[]} list @param {(index: number) => void} [onActivate] */
	const configurePages = (list, onActivate) => {
		pages = list;
		onPageActivate = onActivate ?? (() => {});
		pageTabs = [];
		pageViews = [];
		pageTabsNav?.replaceChildren();
		list.forEach((page, index) => {
			const tab = el("button", "page-tab");
			tab.type = "button";
			const view = doc.getElementById(page.viewId);
			tab.dataset.pageTab = String(index);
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

	/** @param {HTMLElement} target @param {string} value */
	const setText = (target, value) => {
		if (target.textContent !== value) target.textContent = value;
	};

	/** @param {boolean} [animate] */
	const updateHero = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		const entry = periodDefinition(store.activePeriod);
		const totals = stats.periods[entry.key] || stats.periods.allTime;
		const [toTokens, toCost] = [num(totals.total), Number(totals.cost) || 0];
		const anim = store.heroAnim;
		const title = `${full(toTokens)} tokens`;
		if ($("hero-tokens").title !== title) $("hero-tokens").title = title;
		setText($("hero-full"), `${grouped(toTokens)} tokens ${entry.description}`);

		/** @param {boolean} [empty] */ const renderHero = (empty = false) => {
			setText($("hero-tokens"), compact(anim.tokens));
			setText($("hero-cost"), empty ? "—" : cost(anim.cost));
			setText($("hero-cents"), `${entry.description} cents ${cents(empty ? 0 : anim.cost)}`);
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
		meterCell, emptyRow, headerRow, recCards, periodCard, paintPeriod, segmentLegend, syncInk, syncSegInk, syncAllInks, applyPage, configurePages, onPageChange,
		setBar, edit, substitute, updateHero, flush, onRadios, onSeg, renderChrome,
	};
}
