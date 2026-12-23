// @ts-check
/** @import { ChartPoint, ReadoutPoint, FlexEnv, ChartType, BreakdownView, PageContext, DashboardPage, Store, Ui } from "./client.js" */
import { buildHeatmapSlots, compact, cost, full, heatmapLevel, num, parseLocalIso, percent } from "./format.js";
import { mixBreakdown, PERIODS, periodDefinition, rangeMeta as rangeForPeriod } from "./metrics.js";
import { createModels } from "./models.js";

const [BAR_ZERO_RATIO, RH_ZERO_RATIO] = [2 / 151, 2 / 111];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_ORDER = /** @type {readonly (readonly [number, string])[]} */ ([[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]]);

/** @typedef {{ chart: HTMLElement; svg: SVGSVGElement; area: SVGPathElement; line: SVGPathElement; overlay: HTMLElement; crosshair: HTMLElement; dotAccent: HTMLElement; hits: HTMLElement; hitsN: number; focus: (index: number) => void; defaultIdx: number; activeIdx: number; series: ChartPoint[] | null; n: number }} CumulativeState */

/** @param {number} n */
const pad2 = (n) => String(n).padStart(2, "0");

/** @param {{ env: FlexEnv; store: Store; ui: Ui; renderModels: (animate: boolean) => void }} ctx */
export function createCharts(ctx) {
	const { env, store, ui } = ctx;
	const { $, el, node, reducedMotion, syncInk, updateHero, periodCard, paintPeriod, recCards, flush } = ui;

	/** @type {{ node: HTMLDivElement; fill: HTMLElement; point: ChartPoint }[]} */
	let barEntries = [];
	/** @type {ChartPoint | undefined} */
	let barDefaultPoint;
	let barsSeries = /** @type {ChartPoint[] | null} */ (null);
	let barsDensity = "";
	let barsMaxVal = 0;
	let barActiveIdx = 0;
	let barDefaultIdx = 0;
	/** @type {CumulativeState | null} */
	let cumulative = null;
	/** @type {{ scroll: HTMLElement; cellBox: HTMLElement; dates: string[]; days: ReadoutPoint[]; slotDays: number[]; cellNodes: (HTMLElement | null)[]; totals: number[]; costs: number[]; maxVal: number; activeDay: number } | null} */
	let heatmapView = null;
	/** @type {HTMLElement | null} */
	let heatmapScale = null;
	let mixSignature = "";
	let mixBarWidth = /** @type {number | null} */ (null);
	/** @type {{ swatch: HTMLElement; label: HTMLElement; val: HTMLElement; pct: HTMLElement }[]} */
	let mixItems = [];
	let recordsSignature = "";
	let ledgerSignature = "";
	/** @type {{ period: string; nowHour: number; points: ChartPoint[] } | null} */
	let seriesCache = null;
	/** @type {WeakMap<HTMLElement, string>} */
	const rhythmReadouts = new WeakMap();
	let rhythmDefaultReadout = () => {};
	let rhythmSignature = "";
	let rhythmHourIdx = 0;
	let rhythmHourDefault = 0;
	let rhythmRowIdx = 0;
	let rhythmRowDefault = 0;
	const rangeMeta = () => rangeForPeriod(store.activePeriod);

	/** @template {keyof SVGElementTagNameMap} Tag @param {Tag} tag @param {Record<string, string | number>} [attrs] */
	const svgEl = (tag, attrs) => {
		const svgNode = env.document.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const [k, v] of Object.entries(attrs || {})) svgNode.setAttribute(k, String(v));
		return svgNode;
	};

	/** @param {number} maxVal */
	const setGuides = (maxVal) => {
		$("guide-max").textContent = compact(maxVal);
		$("guide-mid").textContent = compact(maxVal / 2);
	};

	/** @param {ReturnType<typeof rangeMeta>} meta @param {ChartPoint[]} series */
	const setRangeAxis = (meta, series) => {
		$("axis-left").textContent = store.activePeriod === "allTime" ? (series[0]?.label ?? meta.left) : meta.left;
		$("axis-right").textContent = meta.right;
	};

	/** @template {{ total: number }} T @param {T[]} list @returns {T | undefined} */
	const peakOf = (list) => list.reduce((best, point) => (num(point.total) > num(best?.total) ? point : best), /** @type {T | undefined} */ (list[0]));

	const mixMeasurable = () => {
		if (env.document.hidden || store.currentPage !== 0) return false;
		const view = $("page-usage");
		return !view.inert && view.getAttribute("aria-hidden") !== "true";
	};

	/** @param {boolean} [animate] */
	const renderMix = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		if (!mixMeasurable()) return;
		const entry = periodDefinition(store.activePeriod);
		const totals = stats.periods[entry.key] || stats.periods.allTime;
		const periodSessions = stats.sessionsByPeriod?.[entry.key] ?? stats.sessions;
		const mix = mixBreakdown(totals);
		const values = mix.map((item) => item.value);
		const [bar, grid] = [$("mix-bar"), $("mix-grid")];
		if (mixBarWidth === null || mixBarWidth <= 0) {
			const width = bar.clientWidth;
			if (!(width > 0)) return;
			mixBarWidth = width;
		}
		const barW = mixBarWidth;
		const signature = `${entry.key}\u0000${entry.label}\u0000${periodSessions}\u0000${values.join(",")}\u0000${barW}`;
		if (mixSignature === signature && bar.classList.contains("ready") && bar.children.length === mix.length
			&& grid.children.length === mix.length && mixItems.length === mix.length) return;
		mixSignature = signature;

		const titleNode = $("mix-title");
		const title = `token mix · ${entry.label}`;
		if (titleNode.textContent !== title) titleNode.textContent = title;
		const totalNode = $("mix-total");
		const totalText = periodSessions > 0 ? `${full(periodSessions)} ${periodSessions === 1 ? "session" : "sessions"}` : "no sessions in period";
		if (totalNode.textContent !== totalText) totalNode.textContent = totalText;

		if (bar.children.length !== mix.length) bar.replaceChildren(...mix.map(({ color }) => {
			const seg = el("span", "mix-seg");
			seg.style.background = color;
			return seg;
		}));

		const [sumParts, activeCount] = [values.reduce((acc, v) => acc + v, 0), values.filter((v) => v > 0).length];
		const usable = Math.max(0, barW - Math.max(0, activeCount - 1) * 2);
		const pcts = values.map((val) => (sumParts > 0 ? (val / sumParts) * 100 : 0));
		const rawWidths = values.map((v) => (v > 0 ? Math.max(2, (v / sumParts) * usable) : 0));
		const rawSum = rawWidths.reduce((a, b) => a + b, 0);
		const scale = rawSum > usable && rawSum > 0 ? usable / rawSum : 1;
		const wasReady = bar.classList.contains("ready");
		const shouldAnimate = animate && !reducedMotion.matches && wasReady;
		if (!shouldAnimate) bar.classList.remove("ready");
		let cursor = 0;
		let stylesChanged = false;

		mix.forEach(({ label }, i) => {
			const [val, seg] = [values[i] ?? 0, bar.children.item(i)];
			if (!seg) return;
			const segment = /** @type {HTMLElement} */ (seg);
			const w = val > 0 ? (rawWidths[i] ?? 0) * scale : 0;
			const transform = `translate3d(${cursor.toFixed(2)}px, 0, 0) scaleX(${(barW > 0 ? w / barW : 0).toFixed(5)})`;
			const opacity = val > 0 ? "1" : "0";
			if (shouldAnimate || segment.style.transform !== transform || segment.style.opacity !== opacity) {
				Object.assign(segment.style, { transform, opacity });
				stylesChanged = true;
			}
			const segmentTitle = val > 0 ? `${label}: ${full(val)} tokens (${(pcts[i] ?? 0).toFixed(1)}%)` : "";
			if (segment.title !== segmentTitle) segment.title = segmentTitle;
			if (val > 0) cursor += w + 2;
		});
		if (!shouldAnimate) {
			if (stylesChanged || !wasReady) flush(bar, "ready");
			else bar.classList.add("ready");
		}

		if (mixItems.length !== mix.length || grid.children.length !== mix.length) {
			grid.replaceChildren();
			mixItems = mix.map(({ label, color }) => {
				const item = el("div", "mix-item");
				const head = el("div", "mix-item-head");
				const swatch = el("span", "mix-swatch");
				swatch.style.background = color;
				const labelNode = el("span", "", label);
				head.append(swatch, labelNode);
				const valNode = el("span");
				const pctNode = el("span", "mix-item-pct");
				const row = el("div", "mix-item-val");
				row.append(valNode, pctNode);
				item.append(head, row);
				grid.append(item);
				return { swatch, label: labelNode, val: valNode, pct: pctNode };
			});
		}
		mix.forEach(({ label, color, value: val, pct }, i) => {
			const nodes = mixItems[i];
			if (!nodes) return;
			if (nodes.swatch.style.background !== color) nodes.swatch.style.background = color;
			if (nodes.label.textContent !== label) nodes.label.textContent = label;
			const valText = compact(val);
			if (nodes.val.textContent !== valText) nodes.val.textContent = valText;
			const valTitle = `${full(val)} tokens`;
			if (nodes.val.title !== valTitle) nodes.val.title = valTitle;
			const pctText = percent(pct);
			if (nodes.pct.textContent !== pctText) nodes.pct.textContent = pctText;
		});
	};

	const renderRecords = () => {
		const streaks = store.panel?.stats?.streaks;
		const current = streaks?.current ?? 0;
		const activeDays = streaks?.activeDays;
		const bestDay = streaks?.bestDay;
		const biggest = streaks?.biggestSession;
		const signature = `${current}\u0000${activeDays ?? ""}\u0000${streaks?.longest ?? 0}\u0000${bestDay ? `${bestDay.total}:${bestDay.date}:${bestDay.cost}` : ""}\u0000${biggest ? `${biggest.total}:${biggest.project}:${biggest.date}` : ""}`;
		const box = $("records");
		if (signature === recordsSignature && box.children.length) return;
		recordsSignature = signature;
		const streakSub = activeDays ? `${full(activeDays)} active ${activeDays === 1 ? "day" : "days"}` : "no active days";

		recCards(box, [
			{ label: "streak", val: `${current}d`, sub: streakSub, tone: current > 0 ? "accent" : "" },
			{ label: "longest", val: `${streaks?.longest ?? 0}d`, sub: "best run" },
			{ label: "best day", val: bestDay ? compact(bestDay.total) : "—", sub: bestDay ? `${bestDay.date} · ${cost(bestDay.cost)}` : "no sessions yet" },
			{ label: "biggest session", val: biggest ? compact(biggest.total) : "—", sub: biggest ? `${biggest.project} · ${biggest.date}` : "no sessions yet" },
		]);
	};

	/** @param {ReadoutPoint | undefined} point */
	const setReadout = (point) => {
		const turns = num(point?.messages);
		const turnText = turns > 0 ? ` · ${full(turns)} ${turns === 1 ? "turn" : "turns"}` : "";
		$("chart-readout").textContent = point
			? `${point.label || point.date || ""} · ${compact(point.total)} tokens · ${cost(point.cost)}${turnText}`
			: "";
	};

	/** @param {ChartPoint} point */
	const barLabel = (point) => `${point.label} · ${full(point.total)} tokens · ${cost(point.cost)}`;

	/** @param {ReadoutPoint} day */
	const heatCellLabel = (day) =>
		`${day.date} · ${full(day.total)} tokens · ${cost(day.cost)} · ${full(day.messages)} ${num(day.messages) === 1 ? "message" : "messages"}`;

	/** @param {boolean} [animate] */
	const renderLedger = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		const box = $("periods");
		let rebuilt = false;

		if (box.querySelectorAll(":scope > .period").length !== PERIODS.length) {
			box.replaceChildren(...PERIODS.map(({ key, label }) => periodCard("period", key, label, "0 turns", (btn, next) => {
				if (store.activePeriod === next) return;
				store.activePeriod = next;
				store.showAllModels = false;
				const buttons = /** @type {NodeListOf<HTMLElement>} */ (box.querySelectorAll("button.period"));
				for (const period of buttons) period.dataset.active = String(period.dataset.period === store.activePeriod);
				syncInk(box, btn, true);
				updateHero(true);
				renderMix(true);
				renderChart(true);
				ctx.renderModels(true);
			})));
			rebuilt = true;
		}

		const signature = `${store.activePeriod}\u0000${PERIODS.map(({ key }) => {
			const totals = stats.periods[key];
			return `${key}:${totals.total}:${totals.cost}:${totals.messages}`;
		}).join("\u0001")}`;
		if (rebuilt || signature !== ledgerSignature) {
			updateHero(animate);
			for (const { key } of PERIODS) {
				const btn = node(box, `.period[data-period="${key}"]`);
				const totals = stats.periods[key];
				const msgs = num(totals.messages);
				paintPeriod(btn, { active: key === store.activePeriod, value: compact(totals.total), title: `${full(totals.total)} tokens`,
					cost: totals.cost > 0 ? cost(totals.cost) : null, meta: `${full(msgs)} ${msgs === 1 ? "turn" : "turns"}` });
			}
			syncInk(box, box.querySelector('.period[data-active="true"]'), false);
			ledgerSignature = signature;
		}

		renderMix(animate);
		renderRecords();
	};

	/** @returns {ChartPoint[]} */
	const getChartSeries = () => {
		const stats = store.panel?.stats;
		if (!stats) return [];
		const period = store.activePeriod;
		const nowHour = new Date(Date.now()).getHours();
		const cache = seriesCache;

		if (period === "today") {
			const hrs = /** @type {{ hour: number; total: number; cost: number; messages: number }[]} */ (Array.isArray(stats.todayHours) && stats.todayHours.length === 24
				? stats.todayHours : Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, cost: 0, messages: 0 })));
			if (cache && cache.period === period && cache.nowHour === nowHour && cache.points.length === hrs.length) {
				let same = true;
				for (let i = 0; i < hrs.length; i++) {
					const [h, point] = [hrs[i], cache.points[i]];
					const label = `${pad2(h?.hour ?? i)}:00`;
					const current = h?.hour === nowHour;
					if (!h || !point || point.label !== label || point.date !== label || num(h.total) !== num(point.total)
						|| (Number(h.cost) || 0) !== (Number(point.cost) || 0) || num(h.messages) !== num(point.messages)
						|| Boolean(point.current) !== current) {
						same = false;
						break;
					}
				}
				if (same) return cache.points;
			}
			const points = hrs.map((h) => ({ label: `${pad2(h.hour)}:00`, date: `${pad2(h.hour)}:00`, total: num(h.total),
				cost: Number(h.cost) || 0, messages: num(h.messages), current: h.hour === nowHour }));
			seriesCache = { period, nowHour, points };
			return points;
		}

		const recent = stats.recentDays || [];
		const days = period === "week" ? recent.slice(-7)
			: period === "allTime" ? (stats.allDays?.length ? stats.allDays : (stats.yearDays?.length ? stats.yearDays : recent))
			: recent;
		if (cache && cache.period === period && cache.nowHour === nowHour && cache.points.length === days.length) {
			let same = true;
			for (let i = 0; i < days.length; i++) {
				const [day, point] = [days[i], cache.points[i]];
				const current = i === days.length - 1;
				if (!day || !point || day.date !== point.date || num(day.total) !== num(point.total)
					|| (Number(day.cost) || 0) !== (Number(point.cost) || 0) || num(day.messages) !== num(point.messages)
					|| Boolean(point.current) !== current) {
					same = false;
					break;
				}
			}
			if (same) return cache.points;
		}
		const points = days.map((d, i) => ({ ...d, label: d.date, current: i === days.length - 1 }));
		seriesCache = { period, nowHour, points };
		return points;
	};

	const setBarTabindex = () => {
		barEntries.forEach((entry, i) => entry.node.setAttribute("tabindex", i === barActiveIdx ? "0" : "-1"));
	};

	/** @param {number} index */
	const focusBar = (index) => {
		const entry = barEntries[index];
		if (!entry) return;
		barActiveIdx = index;
		setBarTabindex();
		setReadout(entry.point);
		entry.node.focus?.();
	};

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderBarsChart = (chart, series, animate) => {
		const density = series.length > 240 ? " ultra-dense" : series.length > 90 ? " dense" : "";
		if (chart.classList.contains("chart-bars") && barsSeries === series && barsDensity === density) return;
		const maxVal = Math.max(1, ...series.map((point) => num(point.total)));
		setGuides(maxVal);
		barDefaultPoint = series.find((point) => point.current) || series.at(-1);
		const shouldAnimate = animate && !reducedMotion.matches;
		if (!chart.classList.contains("chart-bars")) {
			chart.replaceChildren();
			barEntries = [];
		}
		const className = `chart chart-bars${density}${shouldAnimate ? " ready" : ""}`;
		if (chart.className !== className) chart.className = className;
		const previousDefault = barDefaultIdx;
		const previousCount = barEntries.length;
		const currentIdx = series.findIndex((point) => point.current);
		const defaultIdx = currentIdx >= 0 ? currentIdx : Math.max(0, series.length - 1);
		if (previousCount !== series.length || barActiveIdx >= series.length || barActiveIdx === previousDefault) barActiveIdx = defaultIdx;
		barDefaultIdx = defaultIdx;
		for (const entry of barEntries.splice(series.length)) entry.node.remove();
		const entering = series.length > barEntries.length;
		const maxChanged = maxVal !== barsMaxVal;

		series.forEach((point, index) => {
			let entry = barEntries[index];
			if (!entry) {
				const [barNode, fill] = [el("div", "bar"), el("i")];
				fill.style.transform = `scaleY(${BAR_ZERO_RATIO.toFixed(5)})`;
				barNode.append(fill);
				barNode.setAttribute("role", "img");
				barNode.setAttribute("tabindex", "-1");
				barNode.setAttribute("aria-label", barLabel(point));
				entry = { node: barNode, fill, point };
				barNode.title = barLabel(point);
				barNode.classList.toggle("zero", num(point.total) <= 0);
				barNode.classList.toggle("today", point.current);
				const current = entry;
				barNode.addEventListener("pointerenter", () => setReadout(current.point));
				barNode.addEventListener("pointerleave", () => setReadout(barDefaultPoint));
				barNode.addEventListener("focus", () => {
					const index = barEntries.indexOf(current);
					if (index >= 0) {
						barActiveIdx = index;
						setBarTabindex();
					}
					setReadout(current.point);
				});
				barNode.addEventListener("blur", () => setReadout(barDefaultPoint));
				barNode.addEventListener("keydown", (event) => {
					const index = barEntries.indexOf(current);
					if (index < 0) return;
					let next = index;
					if (event.key === "ArrowLeft") next = Math.max(0, index - 1);
					else if (event.key === "ArrowRight") next = Math.min(barEntries.length - 1, index + 1);
					else if (event.key === "Home") next = 0;
					else if (event.key === "End") next = barEntries.length - 1;
					else return;
					event.preventDefault?.();
					focusBar(next);
				});
				chart.append(barNode);
				barEntries.push(entry);
			} else {
				const previous = entry.point;
				entry.point = point;
				const wasZero = num(previous.total) <= 0;
				const isZero = num(point.total) <= 0;
				if (previous.label !== point.label || num(previous.total) !== num(point.total) || (Number(previous.cost) || 0) !== (Number(point.cost) || 0)) {
					const label = barLabel(point);
					entry.node.title = label;
					entry.node.setAttribute("aria-label", label);
				}
				if (wasZero !== isZero) entry.node.classList.toggle("zero", isZero);
				if (Boolean(previous.current) !== Boolean(point.current)) entry.node.classList.toggle("today", point.current);
			}
		});

		setBarTabindex();
		if (shouldAnimate && entering) void chart.offsetWidth;
		for (const entry of barEntries) {
			const next = `scaleY(${(num(entry.point.total) > 0 ? Math.max(0.02, num(entry.point.total) / maxVal) : BAR_ZERO_RATIO).toFixed(5)})`;
			if (maxChanged || shouldAnimate || entry.fill.style.transform !== next) entry.fill.style.transform = next;
		}
		if (!shouldAnimate) flush(chart, "ready");
		barsSeries = series;
		barsDensity = density;
		barsMaxVal = maxVal;

		setReadout(barDefaultPoint);

		const meta = rangeMeta();
		const [total, peak] = [series.reduce((sum, point) => sum + num(point.total), 0), peakOf(series)];
		const avg = total / Math.max(1, series.filter((point) => num(point.total) > 0).length);
		setRangeAxis(meta, series);
		$("chart-summary").textContent = peak && num(peak.total) > 0 ? `peak ${compact(peak.total)} (${peak.label}) · avg ${compact(avg)}/active ${meta.unit}` : meta.empty;
		chart.setAttribute("aria-label", `token usage bar chart for ${meta.margin}, ${full(total)} tokens total`);
	};

	/** @param {HTMLElement} chart @returns {CumulativeState} */
	const createCumulativeSkeleton = (chart) => {
		const svg = svgEl("svg", { class: "svg-graph", viewBox: "0 0 600 152", preserveAspectRatio: "none", "aria-hidden": "true" });
		const defs = svgEl("defs");
		const grad = svgEl("linearGradient", { id: "grad-cum", x1: "0", y1: "0", x2: "0", y2: "1" });
		grad.append(
			svgEl("stop", { offset: "0%", "stop-color": "#d6a84e", "stop-opacity": "0.24" }),
			svgEl("stop", { offset: "100%", "stop-color": "#d6a84e", "stop-opacity": "0.01" }),
		);
		defs.append(grad);
		const area = svgEl("path", { d: "", fill: "url(#grad-cum)" });
		const line = svgEl("path", { d: "", fill: "none", stroke: "var(--accent)", "stroke-width": "1.85", "vector-effect": "non-scaling-stroke" });
		svg.append(defs, area, line);
		const [overlay, crosshair, dotAccent] = [el("div", "svg-overlay active"), el("div", "svg-crosshair"), el("div", "svg-dot dot-accent")];
		overlay.append(crosshair, dotAccent);
		const hits = el("div", "svg-hits");
		chart.append(svg, overlay, hits);
		const state = /** @type {CumulativeState} */ ({
			chart, svg, area, line, overlay, crosshair, dotAccent, hits, hitsN: 0,
			focus: () => {}, defaultIdx: 0, activeIdx: 0, series: null, n: 0,
		});
		hits.addEventListener("pointerleave", () => state.focus(state.defaultIdx));
		return state;
	};

	/** @param {CumulativeState} state @param {number} activeIdx */
	const setCumulativeTabindex = (state, activeIdx) => {
		for (let i = 0; i < state.hits.children.length; i++) {
			const hit = state.hits.children.item(i);
			if (hit) hit.setAttribute("tabindex", i === activeIdx ? "0" : "-1");
		}
	};

	/** @param {CumulativeState} state @param {number} n */
	const syncCumulativeHits = (state, n) => {
		if (state.hitsN === n) return;
		state.hitsN = n;
		state.hits.replaceChildren();
		for (let i = 0; i < n; i++) {
			const hit = el("div", "svg-hit");
			hit.setAttribute("role", "img");
			hit.setAttribute("tabindex", "0");
			hit.addEventListener("pointerenter", () => state.focus(i));
			hit.addEventListener("focus", () => {
				state.activeIdx = i;
				setCumulativeTabindex(state, i);
				state.focus(i);
			});
			hit.addEventListener("blur", () => state.focus(state.defaultIdx));
			hit.addEventListener("keydown", (event) => {
				let next = i;
				if (event.key === "ArrowLeft") next = Math.max(0, i - 1);
				else if (event.key === "ArrowRight") next = Math.min(n - 1, i + 1);
				else if (event.key === "Home") next = 0;
				else if (event.key === "End") next = n - 1;
				else return;
				event.preventDefault?.();
				const target = /** @type {HTMLElement | null} */ (state.hits.children.item(next));
				target?.focus();
			});
			state.hits.append(hit);
		}
	};

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderCumulativeChart = (chart, series, animate) => {
		const n = series.length;
		let state = cumulative;
		const live = !!state && state.chart === chart && state.svg.parentElement === chart;
		if (!n) {
			if (chart.className !== "chart chart-svg") chart.className = "chart chart-svg";
			if (chart.children.length) chart.replaceChildren();
			cumulative = null;
			return;
		}
		if (live && state && state.series === series && state.n === n) return;
		if (!live || !state) {
			chart.className = "chart chart-svg";
			chart.replaceChildren();
			state = createCumulativeSkeleton(chart);
			cumulative = state;
		} else if (chart.className !== "chart chart-svg") {
			chart.className = "chart chart-svg";
		}
		const current = state;

		const stepVals = series.map((d) => num(d.total));
		let running = 0;
		const cumVals = stepVals.map((v) => (running += v));
		const maxVal = Math.max(1, running);
		setGuides(maxVal);

		const [W, H, padTop, padBottom] = [600, 152, 6, 2];
		const usable = H - padTop - padBottom;
		/** @param {number} i */
		const xRatioAt = (i) => (n > 1 ? (i + 0.5) / n : 0.5);
		/** @param {number} v */
		const yAt = (v) => padTop + (1 - Math.min(1, v / maxVal)) * usable;
		const base = (H - padBottom).toFixed(2);
		const span = W.toFixed(2);
		const linePath = n === 1
			? `M0.00,${yAt(cumVals[0] ?? 0).toFixed(2)} L${span},${yAt(cumVals[0] ?? 0).toFixed(2)}`
			: cumVals.map((v, i) => `${i === 0 ? "M" : "L"}${(xRatioAt(i) * W).toFixed(2)},${yAt(v).toFixed(2)}`).join(" ");
		const areaPath = n === 1
			? `${linePath} L${span},${base} L0.00,${base} Z`
			: `${linePath} L${(xRatioAt(n - 1) * W).toFixed(2)},${base} L${(xRatioAt(0) * W).toFixed(2)},${base} Z`;

		current.area.setAttribute("d", areaPath);
		current.line.setAttribute("d", linePath);

		const curIdx = series.findIndex((d) => d.current);
		const defaultIdx = curIdx >= 0 ? curIdx : n - 1;
		/** @param {number} i */
		const cumulativeText = (i) => {
			const [point, cumulativeValue] = [series[i], cumVals[i]];
			if (!point || cumulativeValue === undefined) return "";
			return `${point.label} · ${compact(cumulativeValue)} cumulative (+${compact(stepVals[i])})`;
		};
		/** @param {number} i */
		const focusIndex = (i) => {
			const [point, cumulativeValue] = [series[i], cumVals[i]];
			if (!point || cumulativeValue === undefined) return;
			const xPct = `${(xRatioAt(i) * 100).toFixed(3)}%`;
			Object.assign(current.crosshair.style, { left: xPct });
			Object.assign(current.dotAccent.style, { left: xPct, top: `${((yAt(cumulativeValue) / H) * 100).toFixed(3)}%` });
			$("chart-readout").textContent = cumulativeText(i);
		};
		const previousDefault = current.defaultIdx;
		const countChanged = current.n !== n;
		current.focus = focusIndex;
		current.defaultIdx = defaultIdx;
		if (countChanged || current.activeIdx >= n || current.activeIdx === previousDefault) current.activeIdx = defaultIdx;
		current.series = series;
		current.n = n;
		syncCumulativeHits(current, n);
		for (let i = 0; i < current.hits.children.length; i++) {
			const hit = /** @type {HTMLElement | null} */ (current.hits.children.item(i));
			if (hit) hit.setAttribute("aria-label", cumulativeText(i));
		}
		setCumulativeTabindex(current, current.activeIdx);

		if (animate) {
			current.svg.classList.remove("reveal");
			current.overlay.classList.remove("enter");
			void chart.offsetWidth;
			current.svg.classList.add("reveal");
			current.overlay.classList.add("enter");
		} else {
			current.svg.classList.remove("reveal");
			current.overlay.classList.remove("enter");
		}
		focusIndex(defaultIdx);

		const meta = rangeMeta();
		setRangeAxis(meta, series);
		const active = stepVals.filter((v) => v > 0).length;
		const unitLabel = meta.unit === "hour" ? "hours" : "days";
		$("chart-summary").textContent = running > 0 ? `${meta.margin} total ${compact(running)} · ${active}/${n} active ${unitLabel}` : meta.empty;
		chart.setAttribute("aria-label", `cumulative tokens for ${meta.margin}, ${full(running)} tokens total`);
	};

	/** @param {{ cellNodes: (HTMLElement | null)[]; slotDays: number[]; activeDay: number; days: ReadoutPoint[] }} view @param {number} dayIndex @param {boolean} [moveFocus] */
	const focusHeatDay = (view, dayIndex, moveFocus = true) => {
		const slot = view.slotDays.indexOf(dayIndex);
		const sq = slot >= 0 ? view.cellNodes[slot] : null;
		if (!sq) return;
		view.activeDay = dayIndex;
		view.cellNodes.forEach((cell, index) => {
			if (cell) cell.setAttribute("tabindex", index === slot ? "0" : "-1");
		});
		setReadout(view.days[dayIndex]);
		if (moveFocus) sq.focus?.();
	};

	/** @returns {HTMLElement} */
	const ensureHeatmapScale = () => {
		if (heatmapScale) return heatmapScale;
		const scale = el("span", "hm-scale");
		scale.append(el("span", "", "less"), ...Array.from({ length: 5 }, (_, lvl) => {
			const sw = el("span", "hm-swatch");
			sw.dataset.level = String(lvl);
			return sw;
		}), el("span", "", "more"));
		heatmapScale = scale;
		return scale;
	};

	/** @param {boolean} animate */
	const renderHeatmap = (animate) => {
		const wrap = $("heatmap-wrap");
		wrap.classList.remove("panel-enter");
		const [recent, all, yr] = [store.panel?.stats?.recentDays || [], store.panel?.stats?.allDays || [], store.panel?.stats?.yearDays || []];
		const allTimeDays = all.length ? all : yr.length ? yr : recent;
		/** @type {ReadoutPoint[]} */
		const calDays = store.activePeriod === "today" ? recent.slice(-1)
			: store.activePeriod === "week" ? recent.slice(-7)
			: store.activePeriod === "allTime" ? allTimeDays
			: recent;
		if (!calDays.length) {
			wrap.replaceChildren();
			heatmapView = null;
			return;
		}
		const days = calDays;
		const maxVal = Math.max(1, ...days.map((d) => num(d.total)));
		const view = heatmapView;
		let sameDates = false;
		if (view && view.scroll.parentElement === wrap && view.dates.length === days.length) {
			sameDates = true;
			for (let i = 0; i < days.length; i++) {
				if (days[i]?.date !== view.dates[i]) {
					sameDates = false;
					break;
				}
			}
		}
		let dataChanged = false;

		if (!sameDates) {
			wrap.replaceChildren();
			const { slots: rawSlots, weeks } = buildHeatmapSlots(days);
			let dayIdx = 0;
			const slots = rawSlots.map((day) => (day ? { day, index: dayIdx++ } : null));
			const [scroll, layout] = [el("div", "hm-scroll"), el("div", "hm-layout")];
			layout.append(el("div"));

			const monthsRow = el("div", "hm-months");
			monthsRow.style.gridTemplateColumns = `repeat(${weeks}, 11px)`;
			let lastMonth = -1;
			let lastLabelWeek = -4;
			for (let w = 0; w < weeks; w++) {
				const [cell, firstInWeek] = [el("span", "hm-month"), slots.slice(w * 7, w * 7 + 7).find(Boolean)];
				const m = firstInWeek ? parseLocalIso(firstInWeek.day.date).getMonth() : -1;
				if (m >= 0 && m !== lastMonth && w - lastLabelWeek >= 3) { cell.textContent = MONTH_NAMES[m] ?? ""; lastLabelWeek = w; }
				if (m >= 0) lastMonth = m;
				monthsRow.append(cell);
			}
			layout.append(monthsRow);

			const daysCol = el("div", "hm-days");
			for (const label of ["", "Mon", "", "Wed", "", "Fri", ""]) daysCol.append(el("span", "", label));
			layout.append(daysCol);

			const cellBox = el("div", "hm-cells");
			cellBox.style.gridTemplateColumns = `repeat(${weeks}, 11px)`;
			/** @type {number[]} */
			const slotDays = [];
			/** @type {(HTMLElement | null)[]} */
			const cellNodes = [];
			const totals = /** @type {number[]} */ (new Array(days.length).fill(0));
			const costs = /** @type {number[]} */ (new Array(days.length).fill(0));
			slots.forEach((entry) => {
				if (!entry) {
					const empty = el("div", "hm-sq empty");
					empty.setAttribute("aria-hidden", "true");
					cellBox.append(empty);
					slotDays.push(-1);
					cellNodes.push(null);
					return;
				}
				const { day, index } = entry;
				const val = num(day.total);
				const dayCost = Number(day.cost) || 0;
				const sq = Object.assign(el("div", "hm-sq"), { title: `${day.date} · ${full(day.total)} tokens · ${cost(day.cost)}` });
				sq.setAttribute("role", "img");
				sq.setAttribute("tabindex", index === days.length - 1 ? "0" : "-1");
				sq.setAttribute("aria-label", heatCellLabel(day));
				sq.dataset.level = String(heatmapLevel(val, maxVal));
				sq.dataset.day = String(index);
				if (index === days.length - 1) sq.classList.add("today");
				cellBox.append(sq);
				slotDays.push(index);
				cellNodes.push(sq);
				totals[index] = val;
				costs[index] = dayCost;
			});
			layout.append(cellBox);
			scroll.append(layout);
			wrap.append(scroll);
			const created = {
				scroll, cellBox, dates: days.map((day) => day.date), days, slotDays, cellNodes, totals, costs, maxVal,
				activeDay: days.length - 1,
			};
			/** @param {HTMLElement | null} sq @returns {ReadoutPoint | null} */
			const dayFromNode = (sq) => {
				const idx = sq?.dataset.day;
				if (idx === undefined) return null;
				return created.days[Number(idx)] ?? null;
			};
			/** @param {Event} event @returns {ReadoutPoint | null} */
			const dayFromEvent = (event) => {
				const target = /** @type {HTMLElement | null} */ (event.target);
				return dayFromNode(/** @type {HTMLElement | null} */ (target?.closest(".hm-sq") ?? null));
			};
			const lastDay = () => created.days[created.days.length - 1] ?? null;
			for (let slot = 0; slot < created.cellNodes.length; slot++) {
				const sq = created.cellNodes[slot];
				if (!sq) continue;
				sq.addEventListener("focus", () => {
					const idx = sq.dataset.day;
					if (idx === undefined) setReadout(lastDay() ?? undefined);
					else focusHeatDay(created, Number(idx), false);
				});
				sq.addEventListener("blur", () => setReadout(lastDay() ?? undefined));
				sq.addEventListener("keydown", (event) => {
					let target = -1;
					if (event.key === "ArrowLeft") target = slot - 7;
					else if (event.key === "ArrowRight") target = slot + 7;
					else if (event.key === "ArrowUp") target = slot % 7 === 0 ? -1 : slot - 1;
					else if (event.key === "ArrowDown") target = slot % 7 === 6 ? -1 : slot + 1;
					else if (event.key === "Home") target = created.slotDays.findIndex((day) => day >= 0);
					else if (event.key === "End") target = created.slotDays.findLastIndex((day) => day >= 0);
					else return;
					event.preventDefault?.();
					const nextDay = target >= 0 && target < created.slotDays.length ? created.slotDays[target] : undefined;
					if (nextDay === undefined || nextDay < 0) return;
					focusHeatDay(created, nextDay);
				});
			}
			cellBox.addEventListener("pointerover", (event) => setReadout(dayFromEvent(event) ?? lastDay() ?? undefined));
			cellBox.addEventListener("pointerout", (event) => {
				const next = /** @type {Node | null} */ (event.relatedTarget);
				if (next && cellBox.contains(next)) return;
				setReadout(lastDay() ?? undefined);
			});
			heatmapView = created;
			dataChanged = true;
		} else if (view) {
			const maxChanged = view.maxVal !== maxVal;
			for (let slot = 0; slot < view.slotDays.length; slot++) {
				const dayIndex = view.slotDays[slot];
				if (dayIndex === undefined || dayIndex < 0) continue;
				const day = days[dayIndex];
				const sq = view.cellNodes[slot];
				if (!day || !sq) continue;
				const oldDay = view.days[dayIndex];
				const val = num(day.total);
				const dayCost = Number(day.cost) || 0;
				const changed = val !== view.totals[dayIndex] || dayCost !== view.costs[dayIndex]
					|| day.label !== oldDay?.label || num(day.messages) !== num(oldDay?.messages);
				if (changed) {
					sq.title = `${day.date} · ${full(day.total)} tokens · ${cost(day.cost)}`;
					sq.setAttribute("aria-label", heatCellLabel(day));
					view.totals[dayIndex] = val;
					view.costs[dayIndex] = dayCost;
				}
				if (changed || maxChanged) {
					sq.dataset.level = String(heatmapLevel(val, maxVal));
					dataChanged = true;
				}
			}
			view.days = days;
			view.maxVal = maxVal;
			if (view.activeDay < 0 || view.activeDay >= days.length) view.activeDay = days.length - 1;
			view.cellNodes.forEach((cell, slot) => {
				if (cell) cell.setAttribute("tabindex", view.slotDays[slot] === view.activeDay ? "0" : "-1");
			});
		}

		const scale = ensureHeatmapScale();
		const axisLeft = $("axis-left");
		if (!dataChanged && !animate && axisLeft.children[0] === scale) return;

		const lastDay = days[days.length - 1];
		if (axisLeft.children[0] !== scale) axisLeft.replaceChildren(scale);
		setReadout(lastDay);
		if (animate) flush(wrap, "panel-enter");

		const activeDays = days.filter((d) => num(d.total) > 0).length;
		const peakDay = peakOf(days);
		const dayLabel = days.length === 1 ? "day" : "days";
		const summary = peakDay && num(peakDay.total) > 0
			? `${activeDays}/${days.length} active ${dayLabel} · peak ${compact(peakDay.total)} (${peakDay.date})`
			: rangeMeta().empty;
		const summaryNode = $("chart-summary");
		if (summaryNode.textContent !== summary) summaryNode.textContent = summary;
		const axisRight = $("axis-right");
		if (axisRight.textContent !== "today") axisRight.textContent = "today";
	};

	/** @param {"hour" | "row"} group @param {number} index @param {boolean} [moveFocus] */
	const focusRhythmItem = (group, index, moveFocus = true) => {
		const wrap = $("rhythm-wrap");
		const items = /** @type {HTMLElement[]} */ ([...wrap.querySelectorAll(group === "hour" ? "div.rh-bar" : "div.rd-row")]);
		const item = items[index];
		if (!item) return;
		if (group === "hour") rhythmHourIdx = index;
		else rhythmRowIdx = index;
		items.forEach((node, i) => node.setAttribute("tabindex", i === index ? "0" : "-1"));
		$("chart-readout").textContent = rhythmReadouts.get(item) || "";
		if (moveFocus) item.focus?.();
	};

	/** @param {boolean} animate */
	const renderRhythm = (animate) => {
		const [wrap, rhythm] = [$("rhythm-wrap"), store.panel?.stats?.rhythmByPeriod?.[store.activePeriod] || store.panel?.stats?.rhythm];
		const hours = /** @type {number[]} */ (rhythm && Array.isArray(rhythm.hours) && rhythm.hours.length === 24 ? rhythm.hours : Array.from({ length: 24 }, () => 0));
		const weekdays = /** @type {number[]} */ (rhythm && Array.isArray(rhythm.weekdays) && rhythm.weekdays.length === 7
			? rhythm.weekdays
			: Array.from({ length: 7 }, () => 0));

		const [totalHours, totalDays] = [hours.reduce((s, v) => s + num(v), 0), weekdays.reduce((s, v) => s + num(v), 0)];
		const [maxHour, maxDay] = [Math.max(1, ...hours.map(num)), Math.max(1, ...weekdays.map(num))];
		const peakHour = hours.reduce((best, value, h) => num(value) > num(hours[best]) ? h : best, 0);
		const peakDayIdx = weekdays.reduce((best, value, d) => num(value) > num(weekdays[best]) ? d : best, 0);
		const peakDayLabel = WEEKDAY_ORDER.find(([idx]) => idx === peakDayIdx)?.[1] || "Mon";

		const meta = rangeMeta();
		rhythmDefaultReadout = () => {
			$("chart-readout").textContent = totalHours <= 0 ? meta.empty
				: `peak ${pad2(peakHour)}:00 (${compact(hours[peakHour])}) · ${peakDayLabel} (${compact(weekdays[peakDayIdx])})`;
		};

		const signature = `${store.activePeriod}\u0000${hours.join(",")}\u0000${weekdays.join(",")}`;
		if (!animate && rhythmSignature === signature && wrap.querySelector(".rhythm-grid") && wrap.classList.contains("ready")) return;
		rhythmSignature = signature;

		const [shouldAnimate, firstBuild] = [animate && !reducedMotion.matches, !wrap.querySelector(".rhythm-grid")];
		const [defaultHour, defaultRow] = [peakHour, Math.max(0, WEEKDAY_ORDER.findIndex(([idx]) => idx === peakDayIdx))];
		const [previousHourDefault, previousRowDefault] = [rhythmHourDefault, rhythmRowDefault];
		if (firstBuild || rhythmHourIdx === previousHourDefault || rhythmHourIdx < 0) rhythmHourIdx = defaultHour;
		if (firstBuild || rhythmRowIdx === previousRowDefault || rhythmRowIdx < 0) rhythmRowIdx = defaultRow;
		rhythmHourDefault = defaultHour;
		rhythmRowDefault = defaultRow;
		/** @param {HTMLElement} item @param {"hour" | "row"} group @param {number} index */
		const prepareRhythmItem = (item, group, index) => {
			item.setAttribute("role", "img");
			item.setAttribute("tabindex", "-1");
			item.addEventListener("pointerenter", () => ($("chart-readout").textContent = rhythmReadouts.get(item) || ""));
			item.addEventListener("pointerleave", () => rhythmDefaultReadout());
			item.addEventListener("focus", () => focusRhythmItem(group, index, false));
			item.addEventListener("blur", () => rhythmDefaultReadout());
			item.addEventListener("keydown", (event) => {
				const total = group === "hour" ? 24 : WEEKDAY_ORDER.length;
				let next = index;
				if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = Math.max(0, index - 1);
				else if (event.key === "ArrowRight" || event.key === "ArrowDown") next = Math.min(total - 1, index + 1);
				else if (event.key === "Home") next = 0;
				else if (event.key === "End") next = total - 1;
				else return;
				event.preventDefault?.();
				focusRhythmItem(group, next);
			});
		};

		if (firstBuild) {
			wrap.textContent = "";
			wrap.classList.remove("ready");
			const [grid, hourPanel, barsBox, hourAxis] = [el("div", "rhythm-grid"), el("div", "rhythm-panel"), el("div", "rhythm-hours"), el("div", "rhythm-hour-axis")];
			for (let h = 0; h < 24; h++) {
				const [bar, fill] = [el("div", "rh-bar"), el("i")];
				fill.style.transform = `scaleY(${RH_ZERO_RATIO.toFixed(5)})`;
				bar.append(fill);
				prepareRhythmItem(bar, "hour", h);
				barsBox.append(bar);
			}
			for (const tick of ["00", "06", "12", "18", "23"]) hourAxis.append(el("span", "", tick));
			hourPanel.append(el("span", "rhythm-label", "hour of day"), barsBox, hourAxis);
			grid.append(hourPanel);

			const [dayPanel, daysBox] = [el("div", "rhythm-panel"), el("div", "rhythm-days")];
			WEEKDAY_ORDER.forEach(([, label], orderIndex) => {
				const [row, track, fill] = [el("div", "rd-row"), el("div", "rd-track"), el("span", "rd-fill")];
				fill.style.transform = "scaleX(0)";
				track.append(fill);
				row.append(el("span", "", label), track, el("span", "rd-val", "0"));
				prepareRhythmItem(row, "row", orderIndex);
				daysBox.append(row);
			});
			dayPanel.append(el("span", "rhythm-label", "day of week"), daysBox);
			grid.append(dayPanel);
			wrap.append(grid);
		}

		const rhBars = /** @type {HTMLElement[]} */ ([...wrap.querySelectorAll("div.rh-bar")]);
		const rdRows = /** @type {HTMLElement[]} */ ([...wrap.querySelectorAll("div.rd-row")]);
		const stagger = shouldAnimate && firstBuild;
		if (shouldAnimate) {
			if (firstBuild) flush(wrap, "ready");
			else wrap.classList.add("ready");
		} else wrap.classList.remove("ready");

		rhBars.forEach((bar, h) => {
			const [v, fill] = [num(hours[h]), node(bar, "i")];
			bar.setAttribute("tabindex", h === rhythmHourIdx ? "0" : "-1");
			bar.classList.toggle("zero", v <= 0);
			bar.classList.toggle("peak", v > 0 && h === peakHour);
			const pct = totalHours > 0 ? ((v / totalHours) * 100).toFixed(1) : "0.0";
			const readout = `${pad2(h)}:00–${pad2(h)}:59 · ${compact(v)} tokens (${pct}%)`;
			bar.title = `${pad2(h)}:00–${pad2(h)}:59 · ${full(v)} tokens (${pct}%)`;
			bar.setAttribute("aria-label", readout);
			rhythmReadouts.set(bar, readout);
			Object.assign(fill.style, {
				transitionDelay: stagger ? `${Math.round((h / 23) * 70)}ms` : "",
				transform: `scaleY(${(v > 0 ? Math.max(0.03, v / maxHour) : RH_ZERO_RATIO).toFixed(5)})`,
			});
		});

		WEEKDAY_ORDER.forEach(([idx, label], orderIndex) => {
			const [v, row] = [num(weekdays[idx]), rdRows[orderIndex]];
			if (!row) return;
			row.setAttribute("tabindex", orderIndex === rhythmRowIdx ? "0" : "-1");
			const fill = node(row, ".rd-fill");
			row.classList.toggle("peak", v > 0 && idx === peakDayIdx);
			node(row, ".rd-val").textContent = v > 0 ? compact(v) : "0";
			const pct = totalDays > 0 ? ((v / totalDays) * 100).toFixed(1) : "0.0";
			const readout = `${label} · ${compact(v)} tokens (${pct}%)`;
			row.title = `${label} · ${full(v)} tokens (${pct}%)`;
			row.setAttribute("aria-label", readout);
			rhythmReadouts.set(row, readout);
			Object.assign(fill.style, { transitionDelay: stagger ? `${orderIndex * 20}ms` : "", transform: `scaleX(${(v > 0 ? Math.max(0.03, v / maxDay) : 0).toFixed(5)})` });
		});

		if (!shouldAnimate) flush(wrap, "ready");
		rhythmDefaultReadout();

		$("axis-left").textContent = "local time";
		$("chart-summary").textContent = totalHours > 0 ? `peak hour ${pad2(peakHour)}:00 · peak day ${peakDayLabel}` : meta.empty;
		$("axis-right").textContent = meta.margin;
	};

	/** @param {boolean} [animate] */
	const renderChart = (animate = false) => {
		if (!store.panel?.stats) return;
		animate = animate && !reducedMotion.matches;
		const type = store.chartType;
		const [isHeatmap, isRhythm] = [type === "heatmap", type === "rhythm"];
		$("chart-wrap").hidden = isHeatmap || isRhythm;
		$("heatmap-wrap").hidden = !isHeatmap;
		$("rhythm-wrap").hidden = !isRhythm;
		$("chart-axis").classList.toggle("no-scale", isHeatmap || isRhythm);
		$("chart-margin-note").textContent = rangeMeta().margin;
		if (!isRhythm) {
			$("rhythm-wrap").textContent = "";
			$("rhythm-wrap").classList.remove("ready");
		}
		if (type !== "bars") {
			barEntries = [];
			barDefaultPoint = undefined;
			barsSeries = null;
			barsDensity = "";
			barsMaxVal = 0;
		}
		if (type !== "cumulative") cumulative = null;
		if (isHeatmap || isRhythm) {
			$("chart").textContent = "";
			$("chart").className = "chart";
		}
		if (isHeatmap) return renderHeatmap(animate);
		if (isRhythm) return renderRhythm(animate);

		const [series, chart] = [getChartSeries(), $("chart")];
		if (type === "cumulative") renderCumulativeChart(chart, series, animate);
		else renderBarsChart(chart, series, animate);
	};

	return { renderMix, renderLedger, renderChart, invalidateMixWidth: () => { mixBarWidth = null; } };
}

/** @param {PageContext} ctx @returns {DashboardPage} */
export function createUsagePage(ctx) {
	const { env, store, ui } = ctx;
	const { $ } = ui;
	const models = createModels({ env, store, ui });
	const charts = createCharts({ env, store, ui, renderModels: models.renderModels });

	return {
		id: "usage",
		label: "usage",
		title: "Usage",
		hash: "#usage",
		viewId: "page-usage",
		render(firstLoad) {
			charts.renderLedger(false);
			charts.renderChart(firstLoad);
			models.renderModels(firstLoad);
			models.renderSession();
			models.renderSource();
		},
		tick() {
			models.tickSession();
		},
		bind() {
			ui.onSeg(ui.chartTypeRadios, (radio) => {
				store.chartType = /** @type {ChartType} */ (radio.value);
				try {
					env.localStorage.setItem("flex.chartType", store.chartType);
				} catch {}
				charts.renderChart(true);
			});
			ui.onSeg(ui.breakdownRadios, (radio) => {
				store.breakdownView = /** @type {BreakdownView} */ (radio.value);
				store.showAllModels = false;
				models.renderModels(true);
			});

			let sourceSequence = 0;
			const syncSourceInk = (animate = true) => {
				const seg = ui.sourceRadios[0]?.closest(".seg") ?? null;
				ui.syncSegInk(seg, animate);
			};
			const restoreSource = (animate = true) => {
				const source = store.panel?.meta?.source || "latest";
				for (const radio of ui.sourceRadios) radio.checked = radio.value === source;
				syncSourceInk(animate);
			};
			const switchSource = async (/** @type {HTMLInputElement} */ radio) => {
				const request = ++sourceSequence;
				ctx.invalidateState();
				try {
					const result = await ctx.api.source({ source: radio.value });
					if (request !== sourceSequence) return;
					if (result.ok === false) throw new Error(result.error || "could not switch source");
					await ctx.loadState(store.dirty);
				} catch (error) {
					if (request !== sourceSequence) return;
					restoreSource();
					ctx.reportError(error);
				}
			};
			ui.onRadios(ui.sourceRadios, (radio) => {
				if (radio.checked) void switchSource(radio);
			});
			$("models-toggle").addEventListener("click", () => {
				store.showAllModels = !store.showAllModels;
				models.renderModels(true);
			});

			let relayoutPending = false;
			const relayout = () => {
				if (relayoutPending) return;
				relayoutPending = true;
				env.requestAnimationFrame(() => {
					relayoutPending = false;
					charts.invalidateMixWidth();
					ui.syncAllInks(false);
					charts.renderMix(false);
				});
			};
			env.window.addEventListener("resize", relayout);
			env.document.addEventListener("visibilitychange", () => {
				if (env.document.hidden) return;
				charts.invalidateMixWidth();
				charts.renderMix(false);
			});
			ui.onPageChange((index) => {
				if (index !== 0) return;
				charts.invalidateMixWidth();
				charts.renderMix(false);
			});
			const MixResizeObserver = env.window.ResizeObserver;
			if (typeof MixResizeObserver === "function") new MixResizeObserver(relayout).observe($("mix-bar"));
			if (env.document.fonts) env.document.fonts.ready.then(relayout);
		},
	};
}
