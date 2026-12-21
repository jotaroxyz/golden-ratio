// @ts-check
/** @import { ChartPoint, ReadoutPoint, FlexEnv, ChartType, BreakdownView, PageContext, DashboardPage, Store, Ui } from "./client.js" */
import { buildHeatmapSlots, compact, cost, full, heatmapLevel, num, parseLocalIso, percent } from "./format.js";
import { mixBreakdown, PERIODS, periodDefinition, rangeMeta as rangeForPeriod } from "./metrics.js";
import { createModels } from "./models.js";

const [BAR_ZERO_RATIO, RH_ZERO_RATIO] = [2 / 151, 2 / 111];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_ORDER = /** @type {readonly (readonly [number, string])[]} */ ([[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]]);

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
	/** @type {WeakMap<HTMLElement, string>} */
	const rhythmReadouts = new WeakMap();
	let rhythmDefaultReadout = () => {};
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

	/** @param {boolean} [animate] */
	const renderMix = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		const entry = periodDefinition(store.activePeriod);
		const totals = stats.periods[entry.key] || stats.periods.allTime;
		const periodSessions = stats.sessionsByPeriod?.[entry.key] ?? stats.sessions;
		$("mix-title").textContent = `token mix · ${entry.label}`;
		$("mix-total").textContent = periodSessions > 0 ? `${full(periodSessions)} ${periodSessions === 1 ? "session" : "sessions"}` : "no sessions in period";
		const mix = mixBreakdown(totals);
		const values = mix.map((item) => item.value);
		const sumParts = values.reduce((acc, v) => acc + v, 0);
		const [bar, grid] = [$("mix-bar"), $("mix-grid")];

		if (bar.children.length !== mix.length) bar.replaceChildren(...mix.map(({ color }) => {
			const seg = el("span", "mix-seg");
			seg.style.background = color;
			return seg;
		}));

		const [barW, activeCount] = [bar.clientWidth || 1, values.filter((v) => v > 0).length];
		const usable = Math.max(0, barW - Math.max(0, activeCount - 1) * 2);
		const pcts = values.map((val) => (sumParts > 0 ? (val / sumParts) * 100 : 0));
		const rawWidths = values.map((v) => (v > 0 ? Math.max(2, (v / sumParts) * usable) : 0));
		const rawSum = rawWidths.reduce((a, b) => a + b, 0);
		const scale = rawSum > usable && rawSum > 0 ? usable / rawSum : 1;
		const shouldAnimate = animate && !reducedMotion.matches && bar.classList.contains("ready");
		if (!shouldAnimate) bar.classList.remove("ready");
		let cursor = 0;

		mix.forEach(({ label }, i) => {
			const [val, seg] = [values[i] ?? 0, bar.children.item(i)];
			if (!seg) return;
			const segment = /** @type {HTMLElement} */ (seg);
			const w = val > 0 ? (rawWidths[i] ?? 0) * scale : 0;
			Object.assign(segment.style, { transform: `translate3d(${cursor.toFixed(2)}px, 0, 0) scaleX(${(barW > 0 ? w / barW : 0).toFixed(5)})`, opacity: val > 0 ? "1" : "0" });
			segment.title = val > 0 ? `${label}: ${full(val)} tokens (${(pcts[i] ?? 0).toFixed(1)}%)` : "";
			if (val > 0) cursor += w + 2;
		});
		if (!shouldAnimate) flush(bar, "ready");

		grid.textContent = "";
		for (const { label, color, value: val, pct } of mix) {
			const item = el("div", "mix-item");
			const [head, swatch] = [el("div", "mix-item-head"), el("span", "mix-swatch")];
			const valNode = Object.assign(el("span", "", compact(val)), { title: `${full(val)} tokens` });
			swatch.style.background = color;
			head.append(swatch, el("span", "", label));
			const row = el("div", "mix-item-val");
			row.append(valNode, el("span", "mix-item-pct", percent(pct)));
			item.append(head, row);
			grid.append(item);
		}
	};

	const renderRecords = () => {
		const streaks = store.panel?.stats?.streaks;
		const current = streaks?.current ?? 0;
		const activeDays = streaks?.activeDays;
		const bestDay = streaks?.bestDay;
		const biggest = streaks?.biggestSession;
		const streakSub = activeDays ? `${full(activeDays)} active ${activeDays === 1 ? "day" : "days"}` : "no active days";

		recCards($("records"), [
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

	/** @param {boolean} [animate] */
	const renderLedger = (animate = false) => {
		const stats = store.panel?.stats;
		if (!stats) return;
		updateHero(animate);
		const box = $("periods");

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
		}

		for (const { key } of PERIODS) {
			const btn = node(box, `.period[data-period="${key}"]`);
			const totals = stats.periods[key];
			const msgs = num(totals.messages);
			paintPeriod(btn, { active: key === store.activePeriod, value: compact(totals.total), title: `${full(totals.total)} tokens`,
				cost: totals.cost > 0 ? cost(totals.cost) : null, meta: `${full(msgs)} ${msgs === 1 ? "turn" : "turns"}` });
		}

		syncInk(box, box.querySelector('.period[data-active="true"]'), false);
		renderMix(animate);
		renderRecords();
	};

	/** @returns {ChartPoint[]} */
	const getChartSeries = () => {
		const stats = store.panel?.stats;
		if (!stats) return [];

		if (store.activePeriod === "today") {
			const hrs = /** @type {{ hour: number; total: number; cost: number; messages: number }[]} */ (Array.isArray(stats.todayHours) && stats.todayHours.length === 24
				? stats.todayHours : Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, cost: 0, messages: 0 })));
			const nowHour = new Date().getHours();
			return hrs.map((h) => ({ label: `${pad2(h.hour)}:00`, date: `${pad2(h.hour)}:00`, total: num(h.total),
				cost: Number(h.cost) || 0, messages: num(h.messages), current: h.hour === nowHour }));
		}

		const recent = stats.recentDays || [];
		/** @type {ReadoutPoint[]} */
		const days = store.activePeriod === "week" ? recent.slice(-7)
			: store.activePeriod === "allTime" ? (stats.allDays?.length ? stats.allDays : (stats.yearDays?.length ? stats.yearDays : recent))
			: recent;
		return days.map((d, i) => ({ ...d, label: d.date, current: i === days.length - 1 }));
	};

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderBarsChart = (chart, series, animate) => {
		const density = series.length > 240 ? " ultra-dense" : series.length > 90 ? " dense" : "";
		const maxVal = Math.max(1, ...series.map((point) => num(point.total)));
		setGuides(maxVal);
		barDefaultPoint = series.find((point) => point.current) || series.at(-1);
		const shouldAnimate = animate && !reducedMotion.matches;
		if (!chart.classList.contains("chart-bars")) {
			chart.replaceChildren();
			barEntries = [];
		}
		chart.className = `chart chart-bars${density}${shouldAnimate ? " ready" : ""}`;
		for (const entry of barEntries.splice(series.length)) entry.node.remove();
		const entering = series.length > barEntries.length;

		series.forEach((point, index) => {
			let entry = barEntries[index];
			if (!entry) {
				const [barNode, fill] = [el("div", "bar"), el("i")];
				fill.style.transform = `scaleY(${BAR_ZERO_RATIO.toFixed(5)})`;
				barNode.append(fill);
				barNode.setAttribute("aria-hidden", "true");
				const current = entry = { node: barNode, fill, point };
				barNode.addEventListener("pointerenter", () => setReadout(current.point));
				barNode.addEventListener("pointerleave", () => setReadout(barDefaultPoint));
				chart.append(barNode);
				barEntries.push(entry);
			}
			entry.point = point;
			entry.node.classList.toggle("zero", num(point.total) <= 0);
			entry.node.classList.toggle("today", point.current);
			entry.node.title = `${point.label} · ${full(point.total)} tokens · ${cost(point.cost)}`;
		});

		if (shouldAnimate && entering) void chart.offsetWidth;
		for (const { fill, point } of barEntries) {
			fill.style.transform = `scaleY(${(num(point.total) > 0 ? Math.max(0.02, num(point.total) / maxVal) : BAR_ZERO_RATIO).toFixed(5)})`;
		}
		if (!shouldAnimate) flush(chart, "ready");

		setReadout(barDefaultPoint);

		const meta = rangeMeta();
		const [total, peak] = [series.reduce((sum, point) => sum + num(point.total), 0), peakOf(series)];
		const avg = total / Math.max(1, series.filter((point) => num(point.total) > 0).length);
		setRangeAxis(meta, series);
		$("chart-summary").textContent = peak && num(peak.total) > 0 ? `peak ${compact(peak.total)} (${peak.label}) · avg ${compact(avg)}/active ${meta.unit}` : meta.empty;
		chart.setAttribute("aria-label", `token usage bar chart for ${meta.margin}, ${full(total)} tokens total`);
	};

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderCumulativeChart = (chart, series, animate) => {
		chart.className = "chart chart-svg";
		chart.textContent = "";
		const n = series.length;
		if (!n) return;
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

		const svg = svgEl("svg", { class: animate ? "svg-graph reveal" : "svg-graph", viewBox: `0 0 ${W} ${H}`,
			preserveAspectRatio: "none", "aria-hidden": "true" });
		const defs = svgEl("defs");
		const grad = svgEl("linearGradient", { id: "grad-cum", x1: "0", y1: "0", x2: "0", y2: "1" });
		grad.append(
			svgEl("stop", { offset: "0%", "stop-color": "#d6a84e", "stop-opacity": "0.24" }),
			svgEl("stop", { offset: "100%", "stop-color": "#d6a84e", "stop-opacity": "0.01" }),
		);
		defs.append(grad);
		svg.append(defs, svgEl("path", { d: areaPath, fill: "url(#grad-cum)" }),
			svgEl("path", { d: linePath, fill: "none", stroke: "var(--accent)", "stroke-width": "1.85", "vector-effect": "non-scaling-stroke" }));
		chart.append(svg);

		const [overlay, crosshair, dotAccent] = [
			el("div", animate ? "svg-overlay active enter" : "svg-overlay active"),
			el("div", "svg-crosshair"),
			el("div", "svg-dot dot-accent"),
		];
		overlay.append(crosshair, dotAccent);
		const curIdx = series.findIndex((d) => d.current);
		const defaultIdx = curIdx >= 0 ? curIdx : n - 1;
		/** @param {number} i */
		const focusIndex = (i) => {
			const [point, cumulative] = [series[i], cumVals[i]];
			if (!point || cumulative === undefined) return;
			const xPct = `${(xRatioAt(i) * 100).toFixed(3)}%`;
			Object.assign(crosshair.style, { left: xPct });
			Object.assign(dotAccent.style, { left: xPct, top: `${((yAt(cumulative) / H) * 100).toFixed(3)}%` });
			$("chart-readout").textContent = `${point.label} · ${compact(cumulative)} cumulative (+${compact(stepVals[i])})`;
		};

		const hits = el("div", "svg-hits");
		for (let i = 0; i < n; i++) {
			const hit = el("div", "svg-hit");
			hit.addEventListener("pointerenter", () => focusIndex(i));
			hits.append(hit);
		}
		hits.addEventListener("pointerleave", () => focusIndex(defaultIdx));
		chart.append(overlay, hits);
		focusIndex(defaultIdx);

		const meta = rangeMeta();
		setRangeAxis(meta, series);
		const active = stepVals.filter((v) => v > 0).length;
		const unitLabel = meta.unit === "hour" ? "hours" : "days";
		$("chart-summary").textContent = running > 0 ? `${meta.margin} total ${compact(running)} · ${active}/${n} active ${unitLabel}` : meta.empty;
		chart.setAttribute("aria-label", `cumulative tokens for ${meta.margin}, ${full(running)} tokens total`);
	};

	/** @param {boolean} animate */
	const renderHeatmap = (animate) => {
		const wrap = $("heatmap-wrap");
		wrap.textContent = "";
		wrap.classList.remove("panel-enter");
		const [recent, all, yr] = [store.panel?.stats?.recentDays || [], store.panel?.stats?.allDays || [], store.panel?.stats?.yearDays || []];
		const allTimeDays = all.length ? all : yr.length ? yr : recent;
		/** @type {ReadoutPoint[]} */
		const calDays = store.activePeriod === "today" ? recent.slice(-1)
			: store.activePeriod === "week" ? recent.slice(-7)
			: store.activePeriod === "allTime" ? allTimeDays
			: recent;

		if (!calDays.length) return;
		const maxVal = Math.max(1, ...calDays.map((d) => num(d.total)));
		const { slots: rawSlots, weeks } = buildHeatmapSlots(calDays);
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

		const cells = el("div", "hm-cells");
		cells.style.gridTemplateColumns = `repeat(${weeks}, 11px)`;
		slots.forEach((entry) => {
			if (!entry) return void cells.append(el("div", "hm-sq empty"));
			const { day, index } = entry;
			const val = num(day.total);
			const sq = Object.assign(el("div", "hm-sq"), { title: `${day.date} · ${full(day.total)} tokens · ${cost(day.cost)}` });
			sq.dataset.level = String(heatmapLevel(val, maxVal));
			if (index === calDays.length - 1) sq.classList.add("today");
			sq.addEventListener("pointerenter", () => setReadout(day));
			sq.addEventListener("pointerleave", () => setReadout(calDays[calDays.length - 1]));
			cells.append(sq);
		});
		layout.append(cells);
		scroll.append(layout);
		wrap.append(scroll);

		if (animate) flush(wrap, "panel-enter");
		setReadout(calDays[calDays.length - 1]);

		const scale = el("span", "hm-scale");
		scale.append(el("span", "", "less"), ...Array.from({ length: 5 }, (_, lvl) => {
			const sw = el("span", "hm-swatch");
			sw.dataset.level = String(lvl);
			return sw;
		}), el("span", "", "more"));
		$("axis-left").replaceChildren(scale);

		const activeDays = calDays.filter((d) => num(d.total) > 0).length;
		const peakDay = peakOf(calDays);
		const dayLabel = calDays.length === 1 ? "day" : "days";
		$("chart-summary").textContent = peakDay && num(peakDay.total) > 0
			? `${activeDays}/${calDays.length} active ${dayLabel} · peak ${compact(peakDay.total)} (${peakDay.date})`
			: rangeMeta().empty;
		$("axis-right").textContent = "today";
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

		const [shouldAnimate, firstBuild] = [animate && !reducedMotion.matches, !wrap.querySelector(".rhythm-grid")];
		/** @param {HTMLElement} item */
		const onHover = (item) => {
			item.addEventListener("pointerenter", () => ($("chart-readout").textContent = rhythmReadouts.get(item) || ""));
			item.addEventListener("pointerleave", () => rhythmDefaultReadout());
		};

		if (firstBuild) {
			wrap.textContent = "";
			wrap.classList.remove("ready");
			const [grid, hourPanel, barsBox, hourAxis] = [el("div", "rhythm-grid"), el("div", "rhythm-panel"), el("div", "rhythm-hours"), el("div", "rhythm-hour-axis")];
			for (let h = 0; h < 24; h++) {
				const [bar, fill] = [el("div", "rh-bar"), el("i")];
				fill.style.transform = `scaleY(${RH_ZERO_RATIO.toFixed(5)})`;
				bar.append(fill);
				onHover(bar);
				barsBox.append(bar);
			}
			for (const tick of ["00", "06", "12", "18", "23"]) hourAxis.append(el("span", "", tick));
			hourPanel.append(el("span", "rhythm-label", "hour of day"), barsBox, hourAxis);
			grid.append(hourPanel);

			const [dayPanel, daysBox] = [el("div", "rhythm-panel"), el("div", "rhythm-days")];
			WEEKDAY_ORDER.forEach(([, label]) => {
				const [row, track, fill] = [el("div", "rd-row"), el("div", "rd-track"), el("span", "rd-fill")];
				fill.style.transform = "scaleX(0)";
				track.append(fill);
				row.append(el("span", "", label), track, el("span", "rd-val", "0"));
				onHover(row);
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
			bar.classList.toggle("zero", v <= 0);
			bar.classList.toggle("peak", v > 0 && h === peakHour);
			const pct = totalHours > 0 ? ((v / totalHours) * 100).toFixed(1) : "0.0";
			bar.title = `${pad2(h)}:00–${pad2(h)}:59 · ${full(v)} tokens (${pct}%)`;
			rhythmReadouts.set(bar, `${pad2(h)}:00–${pad2(h)}:59 · ${compact(v)} tokens (${pct}%)`);
			Object.assign(fill.style, {
				transitionDelay: stagger ? `${Math.round((h / 23) * 70)}ms` : "",
				transform: `scaleY(${(v > 0 ? Math.max(0.03, v / maxHour) : RH_ZERO_RATIO).toFixed(5)})`,
			});
		});

		WEEKDAY_ORDER.forEach(([idx, label], orderIndex) => {
			const [v, row] = [num(weekdays[idx]), rdRows[orderIndex]];
			if (!row) return;
			const fill = node(row, ".rd-fill");
			row.classList.toggle("peak", v > 0 && idx === peakDayIdx);
			node(row, ".rd-val").textContent = v > 0 ? compact(v) : "0";
			const pct = totalDays > 0 ? ((v / totalDays) * 100).toFixed(1) : "0.0";
			row.title = `${label} · ${full(v)} tokens (${pct}%)`;
			rhythmReadouts.set(row, `${label} · ${compact(v)} tokens (${pct}%)`);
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

	return { renderMix, renderLedger, renderChart };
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

			const relayout = () => {
				ui.syncAllInks(false);
				charts.renderMix(false);
			};
			env.window.addEventListener("resize", relayout);
			if (env.document.fonts) env.document.fonts.ready.then(relayout);
		},
	};
}
