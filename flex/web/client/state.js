// @ts-check
/// <reference path="./client.d.ts" />
/** @typedef {import("../../panel-state.ts").PanelState} PanelState */
/** @typedef {import("../../session-stats.ts").SessionScopeId} SessionScopeId */
/** @typedef {import("./client.d.ts").Period} Period */
/** @typedef {import("./client.d.ts").Elements} Elements */
/** @typedef {import("./client.d.ts").PresenceForm} PresenceForm */
/** @typedef {readonly [Period, string, string]} PeriodEntry */
/** @typedef {readonly ["cacheRead" | "input" | "output" | "cacheWrite" | "reasoning", string, string]} MixEntry */

const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
export const token = fragment.get("token") || "";
if (token) {
	fragment.delete("token");
	const remaining = fragment.toString();
	history.replaceState(null, "", `${location.pathname}${location.search}${remaining ? `#${remaining}` : ""}`);
}
/**
 * @template {keyof Elements} Id
 * @param {Id} id
 * @returns {Elements[Id]}
 */
export const $ = (id) => /** @type {Elements[Id]} */ (document.getElementById(id));
/** @type {HTMLInputElement[]} */
export const fields = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll("[data-key]")]);
export const targets = [
	$("details"),
	$("state"),
	$("largeImage"),
	$("largeText"),
	$("smallImage"),
	$("smallText"),
	$("btn1Label"),
	$("btn1Url"),
	$("btn2Label"),
	$("btn2Url"),
];
/** @type {HTMLInputElement[]} */
export const radios = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name="activityType"]')]);
/** @type {HTMLInputElement[]} */
export const sourceRadios = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name="source"]')]);
/** @type {HTMLInputElement[]} */
export const chartTypeRadios = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name="chartType"]')]);
/** @type {HTMLInputElement[]} */
export const breakdownRadios = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name="breakdownView"]')]);
/** @type {HTMLInputElement[]} */
export const sessionBreakdownRadios = /** @type {HTMLInputElement[]} */ ([...document.querySelectorAll('input[name="sessionBreakdown"]')]);
/** @type {HTMLElement | null} */
export const pageTabsNav = /** @type {HTMLElement | null} */ (document.querySelector(".page-tabs"));
/** @type {HTMLButtonElement[]} */
export const pageTabs = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll("[data-page-tab]")]);
export const pageViews = [$("page-usage"), $("page-sessions"), $("page-presence")];
export const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
export const PAGE_META = [
	{ id: "usage", title: "Usage", hash: "#usage" },
	{ id: "sessions", title: "Session statistics", hash: "#sessions" },
	{ id: "presence", title: "Discord rich presence", hash: "#presence" },
];

export const CHART_TYPES = new Set(["bars", "cumulative", "heatmap", "rhythm"]);
/** @type {"bars" | "cumulative" | "heatmap" | "rhythm"} */
let savedChartType = "bars";
try {
	const stored = localStorage.getItem("flex.chartType");
	if (stored && CHART_TYPES.has(stored)) savedChartType = /** @type {"bars" | "cumulative" | "heatmap" | "rhythm"} */ (stored);
} catch {}

/** @type {PanelState | null} */
export let state = null;
export let currentPage = Math.max(0, PAGE_META.findIndex((page) => page.hash === location.hash));
/** @type {Period} */
export let activePeriod = "allTime";
/** @type {"bars" | "cumulative" | "heatmap" | "rhythm"} */
export let chartType = savedChartType;
/** @type {"models" | "projects"} */
export let breakdownView = "models";
export let showAllModels = false;
/** @type {SessionScopeId} */
export let activeSessionScope = "allTime";
/** @type {"models" | "projects"} */
export let sessionBreakdownView = "projects";
export let showAllSessionTools = false;
export let expandedSessionId = "";
export let initialLoaded = false;
for (const radio of chartTypeRadios) radio.checked = radio.value === chartType;
/** @type {HTMLInputElement | HTMLTextAreaElement} */
export let lastTarget = $("details");
export let dirty = false;
export let saving = false;
export let editGeneration = 0;
/** @type {{ details: string; state: string }} */
export let shown = { details: "", state: "" };
/** @type {any} */
export let hideTimer = 0;
export const BAR_ZERO_RATIO = 2 / 151;
export const RH_ZERO_RATIO = 2 / 111;
const heroAnim = { raf: 0, tokens: 0, cost: 0, initialized: false };

/**
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<import("./client.d.ts").PanelApiResult>}
 */
export const api = async (path, body) => {
	/** @type {Record<string, string>} */
	const headers = token ? { Authorization: `Bearer ${token}` } : {};
	const init = body === undefined
		? { headers }
		: { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
	const response = await fetch(path, init);
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
	return data;
};

/**
 * @template {keyof HTMLElementTagNameMap} Tag
 * @param {Tag} tag
 * @param {string} [className]
 * @param {string | number} [text]
 * @returns {HTMLElementTagNameMap[Tag]}
 */
export const el = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = String(text);
	return node;
};

/**
 * @param {Element | null} container
 * @param {Element | null} target
 * @param {boolean} [animate]
 */
export const syncInk = (container, target, animate = true) => {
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
export const syncSegInk = (seg, animate = true) => {
	if (!seg) return;
	const checked = seg.querySelector("input:checked");
	syncInk(seg, checked ? checked.closest("label") : null, animate);
};

/** @param {boolean} [animate] */
export const syncAllInks = (animate = false) => {
	const activeTab = pageTabs.find((tab) => Number(tab.dataset.pageTab) === currentPage);
	syncInk(pageTabsNav, activeTab ?? null, animate);
	const periodsBox = $("periods");
	if (periodsBox) syncInk(periodsBox, periodsBox.querySelector('.period[data-active="true"]'), animate);
	for (const id of /** @type {Array<"session-periods" | "session-counts">} */ (["session-periods", "session-counts"])) {
		const box = $(id);
		if (box) syncInk(box, box.querySelector('.period[data-active="true"]'), animate);
	}
	for (const seg of document.querySelectorAll(".seg")) syncSegInk(seg, animate);
};

/**
 * @param {"nav-prev" | "nav-next"} id
 * @param {{ id: string; title: string; hash: string } | undefined} meta
 */
export const updateEdgeNav = (id, meta) => {
	const button = $(id);
	button.disabled = !meta;
	button.setAttribute("aria-hidden", String(!meta));
	if (!meta) return;
	button.title = meta.title;
	button.setAttribute("aria-label", `Go to ${meta.title.toLowerCase()}`);
	const label = button.querySelector(".edge-label");
	if (label) label.textContent = meta.id;
};

/**
 * @param {number} index
 * @param {boolean} animate
 */
export const applyPage = (index, animate) => {
	currentPage = Math.max(0, Math.min(PAGE_META.length - 1, Number(index) || 0));
	const pages = $("pages");
	if (animate) pages.classList.add("ready");
	pages.dataset.page = String(currentPage);
	updateEdgeNav("nav-prev", PAGE_META[currentPage - 1]);
	updateEdgeNav("nav-next", PAGE_META[currentPage + 1]);
	pageViews.forEach((view, idx) => {
		const active = idx === currentPage;
		view.inert = !active;
		view.setAttribute("aria-hidden", String(!active));
	});
	for (const tab of pageTabs) {
		tab.setAttribute("aria-selected", String(Number(tab.dataset.pageTab) === currentPage));
	}
	syncInk(pageTabsNav, pageTabs[currentPage] ?? null, animate);
	if (animate) {
		const hash = PAGE_META[currentPage]?.hash;
		if (hash && location.hash !== hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
	}
};

applyPage(currentPage, false);
requestAnimationFrame(() => {
	$("pages").classList.add("ready");
	syncAllInks(false);
});
document.fonts?.ready.then(() => {
	syncAllInks(false);
	renderMix(false);
});

$("nav-prev").addEventListener("click", () => applyPage(currentPage - 1, true));
$("nav-next").addEventListener("click", () => applyPage(currentPage + 1, true));
for (const tab of pageTabs) {
	tab.addEventListener("click", () => applyPage(Number(tab.dataset.pageTab), true));
}

/**
 * @param {string} kind
 * @param {string} message
 */
export const setBar = (kind, message) => {
	const bar = $("savebar");
	const visible = kind !== "hidden";
	bar.dataset.visible = String(visible);
	bar.dataset.dirty = String(kind === "dirty");
	bar.setAttribute("aria-hidden", String(!visible));
	$("save-status").textContent = message;
	$("save-status").className = `save-status${kind === "error" ? " bad" : ""}`;
	clearTimeout(hideTimer);
};

export const edit = () => {
	editGeneration++;
	dirty = true;
	setBar("dirty", "unsaved changes");
};

/** @returns {PresenceForm} */
export const readForm = () => {
	/** @type {Record<string, unknown>} */
	const presence = {};
	for (const field of fields) {
		const key = field.dataset.key;
		if (!key) continue;
		presence[key] = field.type === "checkbox" ? field.checked : field.value;
	}
	presence.updateIntervalSec = Number(presence.updateIntervalSec) || 20;
	presence.activityType = Number(radios.find((radio) => radio.checked)?.value) || 0;
	presence.buttons = [
		{ label: $("btn1Label").value, url: $("btn1Url").value },
		{ label: $("btn2Label").value, url: $("btn2Url").value },
	].filter((button) => button.label.trim() && button.url.trim());
	return /** @type {PresenceForm} */ (/** @type {unknown} */ (presence));
};

/** @param {unknown} config */
export const writeForm = (config) => {
	const values = /** @type {Record<string, unknown>} */ (config);
	for (const field of fields) {
		const key = field.dataset.key;
		if (!key) continue;
		const value = values[key];
		if (field.type === "checkbox") field.checked = value === true;
		else field.value = typeof value === "string" ? value : value == null ? "" : String(value);
	}
	for (const radio of radios) radio.checked = String(values.activityType ?? 0) === radio.value;
	const rawButtons = values.buttons;
	const buttons = Array.isArray(rawButtons) ? /** @type {{ label?: string; url?: string }[]} */ (rawButtons) : [];
	const [first, second] = buttons;
	$("btn1Label").value = first?.label || "";
	$("btn1Url").value = first?.url || "";
	$("btn2Label").value = second?.label || "";
	$("btn2Url").value = second?.url || "";
};

/**
 * @param {unknown} template
 * @param {number} [maxLen]
 */
export const substitute = (template, maxLen = 128) => substituteTemplate(template, state?.vars, maxLen);

/** @type {readonly [PeriodEntry, PeriodEntry, PeriodEntry, PeriodEntry]} */
export const PERIOD_META = [
	["today", "today", "today"],
	["week", "7 days", "last 7 days"],
	["month", "30 days", "last 30 days"],
	["allTime", "all time", "all time"],
];

/** @type {readonly MixEntry[]} */
export const MIX_BUCKETS = [
	["cacheRead", "cache read", "var(--mix-cache)"],
	["input", "input", "var(--mix-input)"],
	["output", "output", "var(--mix-output)"],
	["cacheWrite", "cache write", "var(--mix-write)"],
	["reasoning", "reasoning", "var(--mix-reason)"],
];

/** @param {boolean} [animate] */
export const updateHero = (animate = false) => {
	const stats = state?.stats;
	if (!stats) return;
	const entry = PERIOD_META.find(([key]) => key === activePeriod) || PERIOD_META[3];
	const totals = stats.periods[entry[0]] || stats.periods.allTime;
	const toTokens = num(totals.total);
	const toCost = Number(totals.cost) || 0;

	$("hero-tokens").title = `${full(toTokens)} tokens`;
	$("hero-full").textContent = toTokens > 0 ? `${grouped(toTokens)} tokens ${entry[2]}` : `0 tokens ${entry[2]}`;

	/** @param {boolean} [empty] */
	const renderHero = (empty = false) => {
		$("hero-tokens").textContent = compact(heroAnim.tokens);
		$("hero-cost").textContent = empty ? "—" : cost(heroAnim.cost);
		$("hero-cents").textContent = `${entry[2]} cents ${cents(empty ? 0 : heroAnim.cost)}`;
	};

	const setFinal = () => {
		heroAnim.tokens = toTokens;
		heroAnim.cost = toCost;
		heroAnim.initialized = true;
		renderHero(toTokens === 0);
	};

	if (heroAnim.raf) {
		cancelAnimationFrame(heroAnim.raf);
		heroAnim.raf = 0;
	}
	if (!animate || !heroAnim.initialized || reducedMotion.matches || (heroAnim.tokens === toTokens && heroAnim.cost === toCost)) {
		setFinal();
		return;
	}

	const fromTokens = heroAnim.tokens;
	const fromCost = heroAnim.cost;
	const start = performance.now();
	const dur = 260;
	/** @param {number} now */
	const tick = (now) => {
		const t = (now - start) / dur;
		if (t >= 1) {
			heroAnim.raf = 0;
			setFinal();
			return;
		}
		const ease = 1 - Math.pow(1 - t, 4);
		heroAnim.tokens = fromTokens + (toTokens - fromTokens) * ease;
		heroAnim.cost = fromCost + (toCost - fromCost) * ease;
		renderHero();
		heroAnim.raf = requestAnimationFrame(tick);
	};
	heroAnim.raf = requestAnimationFrame(tick);
};
