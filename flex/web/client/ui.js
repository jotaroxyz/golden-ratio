// @ts-check
/** @import { Elements, ElementId, FlexEnv } from "./client.js" */
/** @import { createStore } from "./state.js" */
import { cents, compact, cost, full, grouped, num, substituteTemplate } from "./format.js";
import { periodDefinition } from "./metrics.js";

/** @typedef {ReturnType<typeof createStore>} Store */

/**
 * @param {FlexEnv} env
 * @param {Store} store
 */
export function createUi(env, store) {
	const doc = env.document;
	/**
	 * @template {keyof Elements} Id
	 * @param {Id} id
	 * @returns {Elements[Id]}
	 */
	const $ = (id) => /** @type {Elements[Id]} */ (doc.getElementById(id));
	/** @type {HTMLInputElement[]} */
	const fields = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll("[data-key]")]);
	const targets = [
		$("details"), $("state"), $("largeImage"), $("largeText"), $("smallImage"), $("smallText"),
		$("btn1Label"), $("btn1Url"), $("btn2Label"), $("btn2Url"),
	];
	/** @type {HTMLInputElement[]} */
	const radios = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll('input[name="activityType"]')]);
	/** @type {HTMLInputElement[]} */
	const sourceRadios = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll('input[name="source"]')]);
	/** @type {HTMLInputElement[]} */
	const chartTypeRadios = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll('input[name="chartType"]')]);
	/** @type {HTMLInputElement[]} */
	const breakdownRadios = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll('input[name="breakdownView"]')]);
	/** @type {HTMLInputElement[]} */
	const sessionBreakdownRadios = /** @type {HTMLInputElement[]} */ ([...doc.querySelectorAll('input[name="sessionBreakdown"]')]);
	/** @type {HTMLElement | null} */
	const pageTabsNav = /** @type {HTMLElement | null} */ (doc.querySelector(".page-tabs"));
	/** @type {HTMLButtonElement[]} */
	let pageTabs = [];
	/** @type {HTMLElement[]} */
	let pageViews = [];
	/** @type {{ id: string; label: string; title: string; hash: string; viewId: ElementId }[]} */
	let pages = [];
	const reducedMotion = env.window.matchMedia("(prefers-reduced-motion: reduce)");
	for (const radio of chartTypeRadios) radio.checked = radio.value === store.chartType;
	store.lastTarget = $("details");

	/**
	 * @template {keyof HTMLElementTagNameMap} Tag
	 * @param {Tag} tag
	 * @param {string} [className]
	 * @param {string | number} [text]
	 * @returns {HTMLElementTagNameMap[Tag]}
	 */
	const el = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = String(text);
		return node;
	};

	/**
	 * @param {Element | null} container
	 * @param {Element | null} target
	 * @param {boolean} [animate]
	 */
	const syncInk = (container, target, animate = true) => {
		if (!container) return;
		/** @type {HTMLElement | null} */
		let ink = /** @type {HTMLElement | null} */ (container.querySelector(":scope > .slide-ink"));
		if (!ink) {
			ink = el("span", "slide-ink");
			ink.setAttribute("aria-hidden", "true");
			container.append(ink);
		}
		if (!target) {
			ink.style.opacity = "0";
			return;
		}
		const cRect = container.getBoundingClientRect();
		const tRect = target.getBoundingClientRect();
		if (cRect.width === 0 || tRect.width === 0) return;
		const x = tRect.left - cRect.left;
		const y = tRect.bottom - cRect.top - 1;
		const w = tRect.width;
		const nextTransform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scaleX(${w.toFixed(2)})`;
		if (ink.style.transform === nextTransform && ink.style.opacity === "1") return;
		const shouldAnimate = animate && !reducedMotion.matches && ink.classList.contains("ready");
		if (!shouldAnimate) ink.classList.remove("ready");
		ink.style.opacity = "1";
		ink.style.transform = nextTransform;
		if (!shouldAnimate) {
			void ink.offsetWidth;
			ink.classList.add("ready");
		}
	};

	/**
	 * @param {Element | null} seg
	 * @param {boolean} [animate]
	 */
	const syncSegInk = (seg, animate = true) => {
		if (!seg) return;
		const checked = seg.querySelector("input:checked");
		syncInk(seg, checked ? checked.closest("label") : null, animate);
	};

	/** @param {boolean} [animate] */
	const syncAllInks = (animate = false) => {
		const activeTab = pageTabs.find((tab) => Number(tab.dataset.pageTab) === store.currentPage);
		syncInk(pageTabsNav, activeTab ?? null, animate);
		const periodsBox = $("periods");
		if (periodsBox) syncInk(periodsBox, periodsBox.querySelector('.period[data-active="true"]'), animate);
		for (const id of /** @type {Array<"session-periods" | "session-counts">} */ (["session-periods", "session-counts"])) {
			const box = $(id);
			if (box) syncInk(box, box.querySelector('.period[data-active="true"]'), animate);
		}
		for (const seg of doc.querySelectorAll(".seg")) syncSegInk(seg, animate);
	};

	/**
	 * @param {"nav-prev" | "nav-next"} id
	 * @param {{ label: string; title: string } | undefined} page
	 */
	const updateEdgeNav = (id, page) => {
		const button = $(id);
		button.disabled = !page;
		button.setAttribute("aria-hidden", String(!page));
		if (!page) return;
		button.title = page.title;
		button.setAttribute("aria-label", `Go to ${page.title.toLowerCase()}`);
		const label = button.querySelector(".edge-label");
		if (label) label.textContent = page.label;
	};

	/**
	 * @param {number} index
	 * @param {boolean} animate
	 */
	const applyPage = (index, animate) => {
		store.currentPage = Math.max(0, Math.min(Math.max(0, pages.length - 1), Number(index) || 0));
		const pagesBox = $("pages");
		if (animate) pagesBox.classList.add("ready");
		pagesBox.dataset.page = String(store.currentPage);
		pagesBox.style.transform = `translateX(-${store.currentPage * 100}%)`;
		updateEdgeNav("nav-prev", pages[store.currentPage - 1]);
		updateEdgeNav("nav-next", pages[store.currentPage + 1]);
		pageViews.forEach((view, idx) => {
			const active = idx === store.currentPage;
			view.inert = !active;
			view.setAttribute("aria-hidden", String(!active));
		});
		for (const tab of pageTabs) {
			tab.setAttribute("aria-selected", String(Number(tab.dataset.pageTab) === store.currentPage));
		}
		syncInk(pageTabsNav, pageTabs[store.currentPage] ?? null, animate);
		if (animate) {
			const hash = pages[store.currentPage]?.hash;
			if (hash && env.location.hash !== hash) env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${hash}`);
		}
	};

	/**
	 * @param {{ id: string; label: string; title: string; hash: string; viewId: ElementId }[]} list
	 */
	const configurePages = (list) => {
		pages = list;
		pageTabs = [];
		pageViews = [];
		pageTabsNav?.replaceChildren();
		list.forEach((page, index) => {
			const tab = doc.createElement("button");
			tab.type = "button";
			tab.className = "page-tab";
			tab.dataset.pageTab = String(index);
			tab.setAttribute("aria-selected", "false");
			tab.append(el("span", "tab-num", String(index + 1).padStart(2, "0")), el("span", "", page.label));
			tab.addEventListener("click", () => applyPage(index, true));
			pageTabsNav?.append(tab);
			pageTabs.push(tab);
			const view = doc.getElementById(page.viewId);
			if (!view) throw new Error(`missing page view: ${page.viewId}`);
			pageViews.push(/** @type {HTMLElement} */ (view));
		});
		store.currentPage = Math.max(0, list.findIndex((page) => page.hash === env.location.hash));
	};

	/**
	 * @param {string} kind
	 * @param {string} message
	 */
	const setBar = (kind, message) => {
		const bar = $("savebar");
		const visible = kind !== "hidden";
		bar.dataset.visible = String(visible);
		bar.dataset.dirty = String(kind === "dirty");
		bar.setAttribute("aria-hidden", String(!visible));
		$("save-status").textContent = message;
		$("save-status").className = `save-status${kind === "error" ? " bad" : ""}`;
		env.clearTimeout(store.hideTimer);
		store.hideTimer = undefined;
	};

	const edit = () => {
		store.editGeneration++;
		store.dirty = true;
		setBar("dirty", "unsaved changes");
	};

	/**
	 * @param {unknown} template
	 * @param {number} [maxLen]
	 */
	const substitute = (template, maxLen = 128) => substituteTemplate(template, store.panel?.vars, maxLen);

	/** @param {boolean} [animate] */
	const updateHero = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		const entry = periodDefinition(store.activePeriod);
		const totals = stats.periods[entry.key] || stats.periods.allTime;
		const toTokens = num(totals.total);
		const toCost = Number(totals.cost) || 0;

		$("hero-tokens").title = `${full(toTokens)} tokens`;
		$("hero-full").textContent = toTokens > 0 ? `${grouped(toTokens)} tokens ${entry.description}` : `0 tokens ${entry.description}`;

		/** @param {boolean} [empty] */
		const renderHero = (empty = false) => {
			$("hero-tokens").textContent = compact(store.heroAnim.tokens);
			$("hero-cost").textContent = empty ? "—" : cost(store.heroAnim.cost);
			$("hero-cents").textContent = `${entry.description} cents ${cents(empty ? 0 : store.heroAnim.cost)}`;
		};

		const setFinal = () => {
			store.heroAnim.tokens = toTokens;
			store.heroAnim.cost = toCost;
			store.heroAnim.initialized = true;
			renderHero(toTokens === 0);
		};

		if (store.heroAnim.raf) {
			env.cancelAnimationFrame(store.heroAnim.raf);
			store.heroAnim.raf = 0;
		}
		if (!animate || !store.heroAnim.initialized || reducedMotion.matches || (store.heroAnim.tokens === toTokens && store.heroAnim.cost === toCost)) {
			setFinal();
			return;
		}

		const fromTokens = store.heroAnim.tokens;
		const fromCost = store.heroAnim.cost;
		const start = env.performance.now();
		const dur = 260;
		/** @param {number} now */
		const tick = (now) => {
			const t = (now - start) / dur;
			if (t >= 1) {
				store.heroAnim.raf = 0;
				setFinal();
				return;
			}
			const ease = 1 - Math.pow(1 - t, 4);
			store.heroAnim.tokens = fromTokens + (toTokens - fromTokens) * ease;
			store.heroAnim.cost = fromCost + (toCost - fromCost) * ease;
			renderHero();
			store.heroAnim.raf = env.requestAnimationFrame(tick);
		};
		store.heroAnim.raf = env.requestAnimationFrame(tick);
	};

	return {
		$, el, fields, targets, radios, sourceRadios, chartTypeRadios, breakdownRadios, sessionBreakdownRadios,
		reducedMotion, syncInk, syncSegInk, syncAllInks, updateEdgeNav, applyPage, configurePages, setBar, edit, substitute, updateHero,
	};
}

