const token = new URLSearchParams(location.search).get("token") || "";
	const $ = (id) => document.getElementById(id);
	const fields = [...document.querySelectorAll("[data-key]")];
	const targets = [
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
	const radios = [...document.querySelectorAll('input[name="activityType"]')];
	const sourceRadios = [...document.querySelectorAll('input[name="source"]')];
	const chartTypeRadios = [...document.querySelectorAll('input[name="chartType"]')];
	const breakdownRadios = [...document.querySelectorAll('input[name="breakdownView"]')];
	const sessionBreakdownRadios = [...document.querySelectorAll('input[name="sessionBreakdown"]')];
	const pageTabsNav = document.querySelector(".page-tabs");
	const pageTabs = [...document.querySelectorAll("[data-page-tab]")];
	const pageViews = [$("page-usage"), $("page-sessions"), $("page-presence")];
	const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
	const PAGE_META = [
		{ id: "usage", title: "Usage", hash: "#usage" },
		{ id: "sessions", title: "Session statistics", hash: "#sessions" },
		{ id: "presence", title: "Discord rich presence", hash: "#presence" },
	];

	const CHART_TYPES = new Set(["bars", "cumulative", "heatmap", "rhythm"]);
	let savedChartType = "bars";
	try {
		const stored = localStorage.getItem("flex.chartType");
		if (stored && CHART_TYPES.has(stored)) savedChartType = stored;
	} catch {}

	let state = null;
	let currentPage = Math.max(0, PAGE_META.findIndex((page) => page.hash === location.hash));
	let activePeriod = "allTime";
	let chartType = savedChartType;
	let breakdownView = "models";
	let showAllModels = false;
	let activeSessionScope = "allTime";
	let sessionBreakdownView = "projects";
	let showAllSessionTools = false;
	let expandedSessionId = "";
	let initialLoaded = false;
	for (const radio of chartTypeRadios) radio.checked = radio.value === chartType;
	let lastTarget = $("details");
	let dirty = false;
	let saving = false;
	let editGeneration = 0;
	let shown = { details: "", state: "" };
	let hideTimer = 0;
	const BAR_ZERO_RATIO = 2 / 151;
	const RH_ZERO_RATIO = 2 / 111;
	const heroAnim = { raf: 0, tokens: 0, cost: 0, initialized: false };

	const api = async (path, body) => {
		const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
		const response = await fetch(`${path}?token=${encodeURIComponent(token)}`, init);
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || `request failed (${response.status})`);
		return data;
	};

	const el = (tag, className, text) => {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = text;
		return node;
	};

	const syncInk = (container, target, animate = true) => {
		if (!container) return;
		let ink = container.querySelector(":scope > .slide-ink");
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

	const syncSegInk = (seg, animate = true) => {
		if (!seg) return;
		const checked = seg.querySelector("input:checked");
		syncInk(seg, checked ? checked.closest("label") : null, animate);
	};

	const syncAllInks = (animate = false) => {
		const activeTab = pageTabs.find((tab) => Number(tab.dataset.pageTab) === currentPage);
		syncInk(pageTabsNav, activeTab, animate);
		const periodsBox = $("periods");
		if (periodsBox) syncInk(periodsBox, periodsBox.querySelector('.period[data-active="true"]'), animate);
		for (const id of ["session-periods", "session-counts"]) {
			const box = $(id);
			if (box) syncInk(box, box.querySelector('.period[data-active="true"]'), animate);
		}
		for (const seg of document.querySelectorAll(".seg")) syncSegInk(seg, animate);
	};

	const updateEdgeNav = (id, meta) => {
		const button = $(id);
		button.disabled = !meta;
		button.setAttribute("aria-hidden", String(!meta));
		if (!meta) return;
		button.title = meta.title;
		button.setAttribute("aria-label", `Go to ${meta.title.toLowerCase()}`);
		const label = button.querySelector(".edge-label");
		if (label) label.textContent = meta.id;
	};

	const applyPage = (index, animate) => {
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
		syncInk(pageTabsNav, pageTabs[currentPage], animate);
		if (animate) {
			const hash = PAGE_META[currentPage].hash;
			if (location.hash !== hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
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

	const setBar = (kind, message) => {
		const bar = $("savebar");
		const visible = kind !== "hidden";
		bar.dataset.visible = String(visible);
		bar.dataset.dirty = String(kind === "dirty");
		bar.setAttribute("aria-hidden", String(!visible));
		$("save-status").textContent = message;
		$("save-status").className = `save-status${kind === "error" ? " bad" : ""}`;
		clearTimeout(hideTimer);
	};

	const edit = () => {
		editGeneration++;
		dirty = true;
		setBar("dirty", "unsaved changes");
	};

	const readForm = () => {
		const presence = {};
		for (const field of fields) presence[field.dataset.key] = field.type === "checkbox" ? field.checked : field.value;
		presence.updateIntervalSec = Number(presence.updateIntervalSec) || 20;
		presence.activityType = Number(radios.find((radio) => radio.checked)?.value) || 0;
		presence.buttons = [
			{ label: $("btn1Label").value, url: $("btn1Url").value },
			{ label: $("btn2Label").value, url: $("btn2Url").value },
		].filter((button) => button.label.trim() && button.url.trim());
		return presence;
	};

	const writeForm = (config) => {
		for (const field of fields) {
			const value = config[field.dataset.key];
			if (field.type === "checkbox") field.checked = value === true;
			else field.value = value ?? "";
		}
		for (const radio of radios) radio.checked = String(config.activityType ?? 0) === radio.value;
		const [first, second] = config.buttons || [];
		$("btn1Label").value = first?.label || "";
		$("btn1Url").value = first?.url || "";
		$("btn2Label").value = second?.label || "";
		$("btn2Url").value = second?.url || "";
	};

const substitute = (template, maxLen = 128) => substituteTemplate(template, state?.vars, maxLen);
	const PERIOD_META = [
		["today", "today", "today"],
		["week", "7 days", "last 7 days"],
		["month", "30 days", "last 30 days"],
		["allTime", "all time", "all time"],
	];

	const MIX_BUCKETS = [
		["cacheRead", "cache read", "var(--mix-cache)"],
		["input", "input", "var(--mix-input)"],
		["output", "output", "var(--mix-output)"],
		["cacheWrite", "cache write", "var(--mix-write)"],
		["reasoning", "reasoning", "var(--mix-reason)"],
	];

	const updateHero = (animate = false) => {
		const stats = state?.stats;
		if (!stats) return;
		const entry = PERIOD_META.find(([key]) => key === activePeriod) || PERIOD_META[3];
		const totals = stats.periods[entry[0]] || stats.periods.allTime;
		const toTokens = num(totals.total);
		const toCost = Number(totals.cost) || 0;

		$("hero-tokens").title = `${full(toTokens)} tokens`;
		$("hero-full").textContent = toTokens > 0 ? `${grouped(toTokens)} tokens ${entry[2]}` : `0 tokens ${entry[2]}`;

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
