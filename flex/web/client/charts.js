// @ts-check
/// <reference path="./client.d.ts" />
/** @import { ChartPoint, ReadoutPoint } from './client.d.ts' */

/** @param {ParentNode} parent @param {string} selector */
const chartNode = (parent, selector) => {
	const node = parent.querySelector(selector);
	if (!(node instanceof HTMLElement)) throw new Error(`missing chart element: ${selector}`);
	return node;
};

export const renderMix = (animate = false) => {
		const stats = state?.stats;
		if (!stats) return;
		const entry = PERIOD_META.find(([key]) => key === activePeriod) || PERIOD_META[3];
		const totals = stats.periods[entry[0]] || stats.periods.allTime;
		const periodSessions = stats.sessionsByPeriod?.[entry[0]] ?? stats.sessions;
		$("mix-title").textContent = `token mix · ${entry[1]}`;
		$("mix-total").textContent = periodSessions > 0
			? `${full(periodSessions)} ${periodSessions === 1 ? "session" : "sessions"}`
			: "no sessions in period";

		const values = MIX_BUCKETS.map(([key]) => num(totals[key]));
		const sumParts = values.reduce((acc, v) => acc + v, 0);
		const bar = $("mix-bar");
		const grid = $("mix-grid");

		if (bar.children.length !== MIX_BUCKETS.length) {
			bar.textContent = "";
			for (const [, , color] of MIX_BUCKETS) {
				const seg = el("span", "mix-seg");
				seg.style.background = color;
				bar.append(seg);
			}
		}

		const barW = bar.clientWidth || 1;
		const gap = 2;
		const activeCount = values.filter((v) => v > 0).length;
		const usable = Math.max(0, barW - Math.max(0, activeCount - 1) * gap);
		const rawWidths = values.map((v) => (v > 0 && sumParts > 0 ? Math.max(2, (v / sumParts) * usable) : 0));
		const rawSum = rawWidths.reduce((a, b) => a + b, 0);
		const scale = rawSum > usable && rawSum > 0 ? usable / rawSum : 1;

		const shouldAnimate = animate && !reducedMotion.matches && bar.classList.contains("ready");
		if (!shouldAnimate) bar.classList.remove("ready");

		let cursor = 0;
		let seenActive = 0;
		MIX_BUCKETS.forEach(([, label], i) => {
			const val = values[i] ?? 0;
			const pct = sumParts > 0 ? (val / sumParts) * 100 : 0;
			const seg = bar.children.item(i);
			if (!(seg instanceof HTMLElement)) return;
			const w = val > 0 ? (rawWidths[i] ?? 0) * scale : 0;
			const ratio = barW > 0 ? w / barW : 0;
			seg.style.transform = `translate3d(${cursor.toFixed(2)}px, 0, 0) scaleX(${ratio.toFixed(5)})`;
			seg.style.opacity = val > 0 ? "1" : "0";
			seg.title = val > 0 ? `${label}: ${full(val)} tokens (${pct.toFixed(1)}%)` : "";
			if (val > 0) {
				seenActive++;
				cursor += w + (seenActive < activeCount ? gap : 0);
			}
		});
		if (!shouldAnimate) {
			void bar.offsetWidth;
			bar.classList.add("ready");
		}

		grid.textContent = "";
		MIX_BUCKETS.forEach(([, label, color], i) => {
			const val = values[i] ?? 0;
			const pct = sumParts > 0 ? (val / sumParts) * 100 : 0;
			const item = el("div", "mix-item");
			const head = el("div", "mix-item-head");
			const swatch = el("span", "mix-swatch");
			swatch.style.background = color;
			head.append(swatch, el("span", "", label));
			const row = el("div", "mix-item-val");
			const valNode = el("span", "", compact(val));
			valNode.title = `${full(val)} tokens`;
			const pctNode = el("span", "mix-item-pct", sumParts > 0 ? `${pct >= 10 || pct === 0 ? Math.round(pct) : pct.toFixed(1)}%` : "0%");
			row.append(valNode, pctNode);
			item.append(head, row);
			grid.append(item);
		});
	};

	export const renderLedger = (animate = false) => {
		const stats = state?.stats;
		if (!stats) return;
		updateHero(animate);

		const box = $("periods");
		const existing = box.querySelectorAll(":scope > .period");
		if (existing.length !== PERIOD_META.length) {
			box.textContent = "";
			for (const [key, label] of PERIOD_META) {
				const btn = el("button", "period");
				btn.type = "button";
				btn.dataset.period = key;
				btn.append(el("span", "p-label", label));
				const row = el("div", "p-row");
				row.append(el("span", "p-value", "0"), el("span", "p-cost", ""));
				btn.append(row, el("span", "p-meta", "0 turns"));
				btn.addEventListener("click", () => {
					if (activePeriod === key) return;
					activePeriod = key;
					showAllModels = false;
					for (const node of box.querySelectorAll("button.period")) {
						if (!(node instanceof HTMLElement)) continue;
						node.dataset.active = String(node.dataset.period === activePeriod);
					}
					syncInk(box, btn, true);
					updateHero(true);
					renderMix(true);
					renderChart(true);
					renderModels(true);
				});
				box.append(btn);
			}
		}

		for (const [key] of PERIOD_META) {
			const btn = chartNode(box, `.period[data-period="${key}"]`);
			const totals = stats.periods[key];
			btn.dataset.active = String(key === activePeriod);
			const value = chartNode(btn, ".p-value");
			value.textContent = compact(totals.total);
			value.title = `${full(totals.total)} tokens`;
			const costNode = chartNode(btn, ".p-cost");
			costNode.textContent = totals.cost > 0 ? cost(totals.cost) : "";
			costNode.hidden = !(totals.cost > 0);
			const msgs = num(totals.messages);
			chartNode(btn, ".p-meta").textContent = `${full(msgs)} ${msgs === 1 ? "turn" : "turns"}`;
		}
		syncInk(box, box.querySelector('.period[data-active="true"]'), false);
		renderMix(animate);
		renderRecords();
	};

	export const renderRecords = () => {
		const box = $("records");
		box.textContent = "";
		const streaks = state?.stats?.streaks;
		const items = [
			{
				label: "streak",
				val: `${streaks?.current ?? 0}d`,
				sub: streaks?.activeDays ? `${full(streaks.activeDays)} active ${streaks.activeDays === 1 ? "day" : "days"}` : "no active days",
				accent: (streaks?.current ?? 0) > 0,
			},
			{
				label: "longest",
				val: `${streaks?.longest ?? 0}d`,
				sub: "best run",
				accent: false,
			},
			{
				label: "best day",
				val: streaks?.bestDay ? compact(streaks.bestDay.total) : "—",
				sub: streaks?.bestDay ? `${streaks.bestDay.date} · ${cost(streaks.bestDay.cost)}` : "no sessions yet",
				accent: false,
			},
			{
				label: "biggest session",
				val: streaks?.biggestSession ? compact(streaks.biggestSession.total) : "—",
				sub: streaks?.biggestSession ? `${streaks.biggestSession.project} · ${streaks.biggestSession.date}` : "no sessions yet",
				accent: false,
			},
		];
		for (const item of items) {
			const node = el("div", "rec");
			node.append(
				el("span", "rec-label", item.label),
				el("span", `rec-val${item.accent ? " accent" : ""}`, item.val),
				el("span", "rec-sub", item.sub),
			);
			box.append(node);
		}
	};

	/** @param {number} n */
	const pad2 = (n) => String(n).padStart(2, "0");

	/** @param {ReadoutPoint | undefined} point */
	const setReadout = (point) => {
		if (!point) {
			$("chart-readout").textContent = "";
			return;
		}
		const label = point.label || point.date || "";
		const turns = num(point.messages);
		const turnText = turns > 0 ? ` · ${full(turns)} ${turns === 1 ? "turn" : "turns"}` : "";
		$("chart-readout").textContent = `${label} · ${compact(point.total)} tokens · ${cost(point.cost)}${turnText}`;
	};

	/** @template {keyof SVGElementTagNameMap} Tag
	 * @param {Tag} tag @param {Record<string, string | number>} [attrs] */
	const svgEl = (tag, attrs) => {
		const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, String(v));
		return node;
	};

export const RANGE_META = {
		today: { margin: "today", left: "00:00", right: "23:00", empty: "no activity today", unit: "hour" },
		week: { margin: "last 7 days", left: "7d ago", right: "today", empty: "no activity in last 7 days", unit: "day" },
		month: { margin: "last 30 days", left: "30d ago", right: "today", empty: "no activity in last 30 days", unit: "day" },
		allTime: { margin: "all time", left: "start", right: "today", empty: "no activity recorded", unit: "day" },
	};

	/** @returns {ChartPoint[]} */
	const getChartSeries = () => {
		const stats = state?.stats;
		if (!stats) return [];
		if (activePeriod === "today") {
			const hrs = Array.isArray(stats.todayHours) && stats.todayHours.length === 24
				? stats.todayHours
				: Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, cost: 0, messages: 0 }));
			const nowHour = new Date().getHours();
			return hrs.map((h) => ({
				label: `${pad2(h.hour)}:00`,
				date: `${pad2(h.hour)}:00`,
				total: num(h.total),
				cost: Number(h.cost) || 0,
				messages: num(h.messages),
				current: h.hour === nowHour,
			}));
		}
		const recent = stats.recentDays || [];
		if (activePeriod === "week") {
			const slice = recent.slice(-7);
			return slice.map((d, i) => ({ ...d, label: d.date, current: i === slice.length - 1 }));
		}
		if (activePeriod === "allTime") {
			const all = stats.allDays?.length ? stats.allDays : (stats.yearDays?.length ? stats.yearDays : recent);
			return all.map((d, i) => ({ ...d, label: d.date, current: i === all.length - 1 }));
		}
		return recent.map((d, i) => ({ ...d, label: d.date, current: i === recent.length - 1 }));
	};

	/** @type {{ node: HTMLDivElement; fill: HTMLElement; point: ChartPoint }[]} */
	let barEntries = [];
	/** @type {ChartPoint | undefined} */
	let barDefaultPoint;

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderBarsChart = (chart, series, animate) => {
		const density = series.length > 240 ? " ultra-dense" : series.length > 90 ? " dense" : "";
		const maxVal = Math.max(1, ...series.map((point) => num(point.total)));
		$("guide-max").textContent = compact(maxVal);
		$("guide-mid").textContent = compact(maxVal / 2);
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
				const node = el("div", "bar");
				const fill = el("i");
				fill.style.transform = `scaleY(${BAR_ZERO_RATIO.toFixed(5)})`;
				node.append(fill);
				node.setAttribute("aria-hidden", "true");
				entry = { node, fill, point };
				const current = entry;
				node.addEventListener("pointerenter", () => setReadout(current.point));
				node.addEventListener("pointerleave", () => setReadout(barDefaultPoint));
				chart.append(node);
				barEntries.push(entry);
			}
			entry.point = point;
			entry.node.classList.toggle("zero", num(point.total) <= 0);
			entry.node.classList.toggle("today", point.current);
			entry.node.title = `${point.label} · ${full(point.total)} tokens · ${cost(point.cost)}`;
		});

		if (shouldAnimate && entering) void chart.offsetWidth;
		for (const { fill, point } of barEntries) {
			const value = num(point.total);
			const ratio = value > 0 ? Math.max(0.02, value / maxVal) : BAR_ZERO_RATIO;
			fill.style.transform = `scaleY(${ratio.toFixed(5)})`;
		}
		if (!shouldAnimate) {
			void chart.offsetWidth;
			chart.classList.add("ready");
		}

		setReadout(barDefaultPoint);
		const meta = RANGE_META[activePeriod];
		const total = series.reduce((sum, point) => sum + num(point.total), 0);
		const peak = series.reduce((best, point) => num(point.total) > num(best?.total) ? point : best, series[0]);
		const activeCount = series.filter((point) => num(point.total) > 0).length;
		const avg = activeCount > 0 ? total / activeCount : 0;
		$("axis-left").textContent = activePeriod === "allTime" ? (series[0]?.label ?? meta.left) : meta.left;
		$("axis-right").textContent = meta.right;
		$("chart-summary").textContent = peak && num(peak.total) > 0
			? `peak ${compact(peak.total)} (${peak.label}) · avg ${compact(avg)}/active ${meta.unit}`
			: meta.empty;
		chart.setAttribute("aria-label", `token usage bar chart for ${meta.margin}, ${full(total)} tokens total`);
	};

	/** @param {HTMLElement} chart @param {ChartPoint[]} series @param {boolean} animate */
	const renderCumulativeChart = (chart, series, animate) => {
		chart.className = "chart chart-svg";
		chart.textContent = "";
		const n = series.length;
		if (!n) return;

		const stepVals = series.map((d) => num(d.total));
		/** @type {number[]} */
		const cumVals = [];
		let running = 0;
		for (const v of stepVals) {
			running += v;
			cumVals.push(running);
		}

		const maxVal = Math.max(1, running);
		$("guide-max").textContent = compact(maxVal);
		$("guide-mid").textContent = compact(maxVal / 2);

		const W = 600;
		const H = 152;
		const padTop = 6;
		const padBottom = 2;
		const usable = H - padTop - padBottom;
		/** @param {number} i */
		const xRatioAt = (i) => (n > 1 ? (i + 0.5) / n : 0.5);
		/** @param {number} i */
		const xAt = (i) => xRatioAt(i) * W;
		/** @param {number} v */
		const yAt = (v) => padTop + (1 - Math.min(1, v / maxVal)) * usable;
		const linePath = cumVals.map((v, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(2)},${yAt(v).toFixed(2)}`).join(" ");
		const base = (H - padBottom).toFixed(2);
		const areaPath = `${linePath} L${xAt(n - 1).toFixed(2)},${base} L${xAt(0).toFixed(2)},${base} Z`;

		const svg = svgEl("svg", {
			class: animate ? "svg-graph reveal" : "svg-graph",
			viewBox: `0 0 ${W} ${H}`,
			preserveAspectRatio: "none",
			"aria-hidden": "true",
		});
		const defs = svgEl("defs");
		const grad = svgEl("linearGradient", { id: "grad-cum", x1: "0", y1: "0", x2: "0", y2: "1" });
		grad.append(
			svgEl("stop", { offset: "0%", "stop-color": "#d6a84e", "stop-opacity": "0.24" }),
			svgEl("stop", { offset: "100%", "stop-color": "#d6a84e", "stop-opacity": "0.01" }),
		);
		defs.append(grad);
		svg.append(defs);
		svg.append(svgEl("path", { d: areaPath, fill: "url(#grad-cum)" }));
		svg.append(svgEl("path", {
			d: linePath,
			fill: "none",
			stroke: "var(--accent)",
			"stroke-width": "1.85",
			"vector-effect": "non-scaling-stroke",
		}));
		chart.append(svg);

		const overlay = el("div", animate ? "svg-overlay active enter" : "svg-overlay active");
		const crosshair = el("div", "svg-crosshair");
		const dotAccent = el("div", "svg-dot dot-accent");
		overlay.append(crosshair, dotAccent);
		chart.append(overlay);

		const curIdx = series.findIndex((d) => d.current);
		const defaultIdx = curIdx >= 0 ? curIdx : n - 1;
		/** @param {number} i */
		const focusIndex = (i) => {
			const point = series[i];
			const cumulative = cumVals[i];
			if (!point || cumulative === undefined) return;
			const xPct = `${(xRatioAt(i) * 100).toFixed(3)}%`;
			crosshair.style.left = xPct;
			dotAccent.style.left = xPct;
			dotAccent.style.top = `${((yAt(cumulative) / H) * 100).toFixed(3)}%`;
			$("chart-readout").textContent = `${point.label} · ${compact(cumulative)} cumulative (+${compact(stepVals[i])})`;
		};

		const hits = el("div", "svg-hits");
		for (let i = 0; i < n; i++) {
			const hit = el("div", "svg-hit");
			hit.addEventListener("pointerenter", () => focusIndex(i));
			hits.append(hit);
		}
		hits.addEventListener("pointerleave", () => focusIndex(defaultIdx));
		chart.append(hits);

		focusIndex(defaultIdx);
		const meta = RANGE_META[activePeriod] || RANGE_META.allTime;
		$("axis-left").textContent = activePeriod === "allTime" ? (series[0]?.label ?? meta.left) : meta.left;
		$("axis-right").textContent = meta.right;
		const activeCount = stepVals.filter((v) => v > 0).length;
		const pluralUnit = meta.unit === "hour" ? "hours" : "days";
		$("chart-summary").textContent = running > 0
			? `${meta.margin} total ${compact(running)} · ${activeCount}/${n} active ${pluralUnit}`
			: meta.empty;
		chart.setAttribute("aria-label", `cumulative tokens for ${meta.margin}, ${full(running)} tokens total`);
	};

	const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

	/** @param {boolean} animate */
	const renderHeatmap = (animate) => {
		const wrap = $("heatmap-wrap");
		wrap.textContent = "";
		wrap.classList.remove("panel-enter");
		const recent = state?.stats?.recentDays || [];
		/** @type {ReadoutPoint[]} */
		let calDays = recent;
		if (activePeriod === "today") calDays = recent.slice(-1);
		else if (activePeriod === "week") calDays = recent.slice(-7);
		else if (activePeriod === "allTime") {
			const all = state?.stats?.allDays || [];
			const yr = state?.stats?.yearDays || [];
			calDays = all.length >= yr.length ? all : yr;
			if (!calDays.length) calDays = recent;
		}
		if (!calDays.length) return;

		const maxVal = Math.max(1, ...calDays.map((d) => num(d.total)));
		/** @param {number} val */
	const levelOf = (val) => heatmapLevel(val, maxVal);
		const { slots: rawSlots, weeks } = buildHeatmapSlots(calDays);
		let dayIdx = 0;
		const slots = rawSlots.map((day) => (day ? { day, index: dayIdx++ } : null));

		const scroll = el("div", "hm-scroll");
		const layout = el("div", "hm-layout");

		layout.append(el("div"));
		const monthsRow = el("div", "hm-months");
		monthsRow.style.gridTemplateColumns = `repeat(${weeks}, 11px)`;
		let lastMonth = -1;
		let lastLabelWeek = -4;
		for (let w = 0; w < weeks; w++) {
			const cell = el("span", "hm-month");
			const firstInWeek = slots.slice(w * 7, w * 7 + 7).find(Boolean);
			if (firstInWeek) {
				const m = parseLocalIso(firstInWeek.day.date).getMonth();
				if (m !== lastMonth && w - lastLabelWeek >= 3) {
					cell.textContent = MONTH_NAMES[m] ?? "";
					lastLabelWeek = w;
				}
				lastMonth = m;
			}
			monthsRow.append(cell);
		}
		layout.append(monthsRow);

		const daysCol = el("div", "hm-days");
		for (const label of ["", "Mon", "", "Wed", "", "Fri", ""]) daysCol.append(el("span", "", label));
		layout.append(daysCol);

		const cells = el("div", "hm-cells");
		cells.style.gridTemplateColumns = `repeat(${weeks}, 11px)`;
		for (const entry of slots) {
			if (!entry) {
				cells.append(el("div", "hm-sq empty"));
				continue;
			}
			const { day, index } = entry;
			const val = num(day.total);
			const sq = el("div", "hm-sq");
			sq.dataset.level = String(levelOf(val));
			if (index === calDays.length - 1) sq.classList.add("today");
			sq.title = `${day.date} · ${full(day.total)} tokens · ${cost(day.cost)}`;
			sq.addEventListener("pointerenter", () => setReadout(day));
			sq.addEventListener("pointerleave", () => setReadout(calDays[calDays.length - 1]));
			cells.append(sq);
		}
		layout.append(cells);
		scroll.append(layout);
		wrap.append(scroll);
		if (animate) {
			void wrap.offsetWidth;
			wrap.classList.add("panel-enter");
		}
		setReadout(calDays[calDays.length - 1]);

		const axisLeft = $("axis-left");
		axisLeft.textContent = "";
		const scale = el("span", "hm-scale");
		scale.append(el("span", "", "less"));
		for (let lvl = 0; lvl <= 4; lvl++) {
			const sw = el("span", "hm-swatch");
			sw.dataset.level = String(lvl);
			scale.append(sw);
		}
		scale.append(el("span", "", "more"));
		axisLeft.append(scale);

		const activeDays = calDays.filter((d) => num(d.total) > 0).length;
		const peakDay = calDays.reduce((best, day) => (num(day.total) > num(best?.total) ? day : best), calDays[0]);
		$("chart-summary").textContent = peakDay && num(peakDay.total) > 0
			? `${activeDays}/${calDays.length} active ${calDays.length === 1 ? "day" : "days"} · peak ${compact(peakDay.total)} (${peakDay.date})`
			: (RANGE_META[activePeriod]?.empty || "no activity recorded");
		$("axis-right").textContent = "today";
	};

	/** @type {readonly (readonly [number, string])[]} */
	const WEEKDAY_ORDER = [
		[1, "Mon"],
		[2, "Tue"],
		[3, "Wed"],
		[4, "Thu"],
		[5, "Fri"],
		[6, "Sat"],
		[0, "Sun"],
	];

	/** @type {WeakMap<HTMLElement, string>} */
	const rhythmReadouts = new WeakMap();
	let rhythmDefaultReadout = () => {};

	/** @param {boolean} animate */
	const renderRhythm = (animate) => {
		const wrap = $("rhythm-wrap");
		const rhythm = state?.stats?.rhythmByPeriod?.[activePeriod] || state?.stats?.rhythm;
		const hours = rhythm && Array.isArray(rhythm.hours) && rhythm.hours.length === 24 ? rhythm.hours : Array.from({ length: 24 }, () => 0);
		const weekdays = rhythm && Array.isArray(rhythm.weekdays) && rhythm.weekdays.length === 7 ? rhythm.weekdays : Array.from({ length: 7 }, () => 0);
		const totalHours = hours.reduce((s, v) => s + num(v), 0);
		const totalDays = weekdays.reduce((s, v) => s + num(v), 0);
		const maxHour = Math.max(1, ...hours.map(num));
		const maxDay = Math.max(1, ...weekdays.map(num));
		let peakHour = 0;
		for (let h = 1; h < 24; h++) if (num(hours[h]) > num(hours[peakHour])) peakHour = h;
		let peakDayIdx = 0;
		for (let d = 1; d < 7; d++) if (num(weekdays[d]) > num(weekdays[peakDayIdx])) peakDayIdx = d;
		const peakDayLabel = WEEKDAY_ORDER.find(([idx]) => idx === peakDayIdx)?.[1] || "Mon";
		const meta = RANGE_META[activePeriod] || RANGE_META.allTime;

		const defaultReadout = () => {
			if (totalHours <= 0) {
				$("chart-readout").textContent = meta.empty;
				return;
			}
			$("chart-readout").textContent = `peak ${pad2(peakHour)}:00 (${compact(hours[peakHour])}) · ${peakDayLabel} (${compact(weekdays[peakDayIdx])})`;
		};
		rhythmDefaultReadout = defaultReadout;

		const shouldAnimate = animate && !reducedMotion.matches;
		const firstBuild = !wrap.querySelector(".rhythm-grid");
		if (firstBuild) {
			wrap.textContent = "";
			wrap.classList.remove("ready");
			const grid = el("div", "rhythm-grid");

			const hourPanel = el("div", "rhythm-panel");
			hourPanel.append(el("span", "rhythm-label", "hour of day"));
			const barsBox = el("div", "rhythm-hours");
			for (let h = 0; h < 24; h++) {
				const bar = el("div", "rh-bar");
				const fill = el("i");
				fill.style.transform = `scaleY(${RH_ZERO_RATIO.toFixed(5)})`;
				bar.append(fill);
				bar.addEventListener("pointerenter", () => { $("chart-readout").textContent = rhythmReadouts.get(bar) || ""; });
				bar.addEventListener("pointerleave", () => rhythmDefaultReadout());
				barsBox.append(bar);
			}
			hourPanel.append(barsBox);
			const hourAxis = el("div", "rhythm-hour-axis");
			for (const tick of ["00", "06", "12", "18", "23"]) hourAxis.append(el("span", "", tick));
			hourPanel.append(hourAxis);
			grid.append(hourPanel);

			const dayPanel = el("div", "rhythm-panel");
			dayPanel.append(el("span", "rhythm-label", "day of week"));
			const daysBox = el("div", "rhythm-days");
			WEEKDAY_ORDER.forEach(([, label]) => {
				const row = el("div", "rd-row");
				row.append(el("span", "", label));
				const track = el("div", "rd-track");
				const fill = el("span", "rd-fill");
				fill.style.transform = "scaleX(0)";
				track.append(fill);
				row.append(track, el("span", "rd-val", "0"));
				row.addEventListener("pointerenter", () => { $("chart-readout").textContent = rhythmReadouts.get(row) || ""; });
				row.addEventListener("pointerleave", () => rhythmDefaultReadout());
				daysBox.append(row);
			});
			dayPanel.append(daysBox);
			grid.append(dayPanel);
			wrap.append(grid);
		}

		const rhBars = [...wrap.querySelectorAll("div.rh-bar")].filter((node) => node instanceof HTMLElement);
		const rdRows = [...wrap.querySelectorAll("div.rd-row")];

		/** @param {boolean} stagger */
		const applyTargets = (stagger) => {
			rhBars.forEach((bar, h) => {
				const v = num(hours[h]);
				const fill = chartNode(bar, "i");
				bar.classList.toggle("zero", v <= 0);
				bar.classList.toggle("peak", v > 0 && h === peakHour);
				const pct = totalHours > 0 ? ((v / totalHours) * 100).toFixed(1) : "0.0";
				bar.title = `${pad2(h)}:00–${pad2(h)}:59 · ${full(v)} tokens (${pct}%)`;
				rhythmReadouts.set(bar, `${pad2(h)}:00–${pad2(h)}:59 · ${compact(v)} tokens (${pct}%)`);
				const ratio = v > 0 ? Math.max(0.03, v / maxHour) : RH_ZERO_RATIO;
				fill.style.transitionDelay = stagger ? `${Math.round((h / 23) * 70)}ms` : "";
				fill.style.transform = `scaleY(${ratio.toFixed(5)})`;
			});
			WEEKDAY_ORDER.forEach(([idx, label], orderIndex) => {
				const v = num(weekdays[idx]);
				const row = rdRows[orderIndex];
				if (!(row instanceof HTMLElement)) return;
				const fill = chartNode(row, ".rd-fill");
				row.classList.toggle("peak", v > 0 && idx === peakDayIdx);
				chartNode(row, ".rd-val").textContent = v > 0 ? compact(v) : "0";
				const pct = totalDays > 0 ? ((v / totalDays) * 100).toFixed(1) : "0.0";
				row.title = `${label} · ${full(v)} tokens (${pct}%)`;
				rhythmReadouts.set(row, `${label} · ${compact(v)} tokens (${pct}%)`);
				const ratio = v > 0 ? Math.max(0.03, v / maxDay) : 0;
				fill.style.transitionDelay = stagger ? `${orderIndex * 20}ms` : "";
				fill.style.transform = `scaleX(${ratio.toFixed(5)})`;
			});
		};

		if (!shouldAnimate) {
			wrap.classList.remove("ready");
			applyTargets(false);
			void wrap.offsetWidth;
			wrap.classList.add("ready");
		} else if (firstBuild) {
			void wrap.offsetWidth;
			wrap.classList.add("ready");
			applyTargets(true);
		} else {
			wrap.classList.add("ready");
			applyTargets(false);
		}

		defaultReadout();
		$("axis-left").textContent = "local time";
		$("chart-summary").textContent = totalHours > 0
			? `peak hour ${pad2(peakHour)}:00 · peak day ${peakDayLabel}`
			: meta.empty;
		$("axis-right").textContent = meta.margin;
	};

	export const renderChart = (animate = false) => {
		const stats = state?.stats;
		if (!stats) return;
		animate = animate && !reducedMotion.matches;
		const isHeatmap = chartType === "heatmap";
		const isRhythm = chartType === "rhythm";
		$("chart-wrap").hidden = isHeatmap || isRhythm;
		$("heatmap-wrap").hidden = !isHeatmap;
		$("rhythm-wrap").hidden = !isRhythm;
		$("chart-axis").classList.toggle("no-scale", isHeatmap || isRhythm);
		$("chart-margin-note").textContent = (RANGE_META[activePeriod] || RANGE_META.allTime).margin;

		if (!isRhythm) {
			$("rhythm-wrap").textContent = "";
			$("rhythm-wrap").classList.remove("ready");
		}
		if (isHeatmap || isRhythm) {
			$("chart").textContent = "";
			$("chart").className = "chart";
		}
		if (isHeatmap) {
			renderHeatmap(animate);
			return;
		}
		if (isRhythm) {
			renderRhythm(animate);
			return;
		}
		const series = getChartSeries();
		const chart = $("chart");
		if (chartType === "cumulative") renderCumulativeChart(chart, series, animate);
		else renderBarsChart(chart, series, animate);
	};
