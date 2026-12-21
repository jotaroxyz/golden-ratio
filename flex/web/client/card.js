// @ts-check
/** @import { FlexEnv, Store, Ui } from "./client.js" */
/** @typedef {import("../../usage-aggregate.ts").DaySummary} DaySummary */
/** @typedef {import("../../usage-aggregate.ts").DailyUsage} DailyUsage */
import { buildHeatmapSlots, compact, cost, full, grouped, heatmapLevel, localDateKey, num } from "./format.js";
import { cacheHitRate, promptTokenCount, sharePercent } from "./metrics.js";

/** @param {{ env: FlexEnv; store: Store; ui: Ui }} ctx */
export function createCard(ctx) {
	const { env, store, ui } = ctx;
	const { $ } = ui;

	const renderFlexCard = () => {
		const canvas = $("card-canvas");
		const c = canvas.getContext("2d");
		if (!c) return;
		const [W, H, S] = [1200, 630, 2];
		// Draw in logical 1200x630 coordinates at 2x for crisp PNG export.
		if (canvas.width !== W * S || canvas.height !== H * S) Object.assign(canvas, { width: W * S, height: H * S });
		if (typeof c.setTransform === "function") c.setTransform(S, 0, 0, S, 0, 0);
		else c.scale(S, S);

		const [sans, mono] = ['ui-sans-serif, "Segoe UI", system-ui, -apple-system, sans-serif', 'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace'];
		const stats = store.panel?.stats;
		const [all, streaks] = [stats?.periods?.allTime || { total: 0, cost: 0, messages: 0, input: 0, cacheRead: 0 }, stats?.streaks];
		const pad = 56;
		const rootStyle = env.getComputedStyle(env.document.documentElement);
		/** @param {string} name @param {string} fallback */
		const cssVar = (name, fallback) => rootStyle.getPropertyValue(name).trim() || fallback;

		const pal = {
			bg: cssVar("--bg", "#0b0c0e"), accent: cssVar("--accent", "#d6a84e"), rule: cssVar("--rule", "#262a30"),
			ruleSoft: cssVar("--rule-soft", "#1c1f24"), ink: cssVar("--ink", "#e8e6e3"), ink2: cssVar("--ink-2", "#8a8f98"), ink3: cssVar("--ink-3", "#777d87"),
		};

		/** @param {number} x @param {number} y @param {number} w @param {number} h @param {string} fill */
		const rect = (x, y, w, h, fill) => {
			c.fillStyle = fill;
			c.fillRect(x, y, w, h);
		};

		/** @param {number} x1 @param {number} y1 @param {number} x2 @param {number} y2 @param {string} color */
		const rule = (x1, y1, x2, y2, color) => {
			c.strokeStyle = color;
			c.beginPath();
			c.moveTo(x1, y1);
			c.lineTo(x2, y2);
			c.stroke();
		};

		/** @param {string} value @param {number} x @param {number} y @param {string} font @param {string} fill @param {CanvasTextAlign} [align] */
		const text = (value, x, y, font, fill, align) => {
			Object.assign(c, { font, fillStyle: fill });
			if (align) c.textAlign = align;
			c.fillText(value, x, y);
			if (align) c.textAlign = "left";
		};

		rect(0, 0, W, H, pal.bg);
		rect(0, 0, W, 3, pal.accent);
		Object.assign(c, { strokeStyle: pal.rule, lineWidth: 1 });
		c.strokeRect(0.5, 0.5, W - 1, H - 1);
		text("φ", pad, 56, `600 22px ${mono}`, pal.accent);
		text("flex", pad + 24, 55, `500 18px ${sans}`, pal.ink);
		text(`${full(stats?.sessions || 0)} sessions · ${localDateKey()}`, W - pad, 54, `400 14px ${mono}`, pal.ink2, "right");
		rule(pad, 78, W - pad, 78, pal.ruleSoft);

		const heroText = compact(all.total);
		Object.assign(c, { font: `400 84px ${mono}`, fillStyle: pal.ink });
		c.fillText(heroText, pad, 174);
		text("TOKENS", pad + c.measureText(heroText).width + 20, 172, `500 15px ${sans}`, pal.ink2);
		const costText = all.total > 0 ? cost(all.cost) : "—";
		c.font = `500 22px ${mono}`;
		const costW = c.measureText(costText).width + 28;
		const badgeX = W - pad - costW;
		rect(badgeX, 132, costW, 44, "rgba(214, 168, 78, 0.08)");
		c.strokeStyle = "rgba(214, 168, 78, 0.35)";
		c.strokeRect(badgeX + 0.5, 132.5, costW - 1, 43);
		text(costText, badgeX + costW / 2, 161, `500 22px ${mono}`, pal.accent, "center");
		const [promptTok, streakVal] = [promptTokenCount(all), streaks?.current ?? 0];
		const subParts = [
			`${grouped(all.total)} tokens all time`,
			`${full(all.messages || 0)} turns`,
			`${promptTok > 0 ? Math.round(cacheHitRate(all)) : 0}% cached`,
		];
		if (streakVal > 0) subParts.push(`${streakVal}d streak`);
		text(subParts.join("  ·  "), pad, 206, `400 14px ${mono}`, pal.ink2);

		const [calDays, hmY] = [/** @type {(DaySummary | DailyUsage)[]} */ (stats?.yearDays?.length ? stats.yearDays : (stats?.recentDays || [])), 238];
		if (calDays.length) {
			const maxVal = Math.max(1, ...calDays.map((d) => num(d.total)));
			const colors = ["#16191f", "rgba(214, 168, 78, 0.24)", "rgba(214, 168, 78, 0.46)", "rgba(214, 168, 78, 0.72)", pal.accent];
			const { slots, weeks } = buildHeatmapSlots(calDays);
			const gap = 4;
			const sq = Math.min(16, Math.floor(((W - pad * 2) - (weeks - 1) * gap) / weeks));

			for (let i = 0; i < slots.length; i++) {
				const entry = slots[i];
				if (!entry) continue;
				const [col, row] = [Math.floor(i / 7), i % 7];
				const [x, y] = [pad + col * (sq + gap), hmY + row * (sq + gap)];
				Object.assign(c, { fillStyle: colors[heatmapLevel(num(entry.total), maxVal)] ?? pal.accent });
				c.beginPath();
				c.roundRect(x, y, sq, sq, 2);
				c.fill();
			}

			const hmFoot = hmY + 7 * (sq + gap) + 14;
			text(calDays.length > 30 ? "LAST 12 MONTHS" : "LAST 30 DAYS", pad, hmFoot, `400 11px ${mono}`, pal.ink3);
			const activeDays = calDays.filter((d) => num(d.total) > 0).length;
			text(`${activeDays}/${calDays.length} ACTIVE DAYS`, pad + weeks * sq + (weeks - 1) * gap, hmFoot, `400 11px ${mono}`, pal.ink3, "right");
		}

		const footY = 414;
		rule(pad, footY, W - pad, footY, pal.rule);
		const [colMid, topModels] = [pad + 560, /** @type {{ model: string; total: number }[]} */ (stats?.models || []).slice(0, 3)];
		const totalTok = Math.max(1, all.total);
		text("TOP MODELS", pad, footY + 30, `500 12px ${sans}`, pal.ink3);
		const maxModelTok = Math.max(1, ...topModels.map((m) => m.total || 0));

		topModels.forEach((m, idx) => {
			const y = footY + 62 + idx * 46;
			text(m.model.length > 34 ? `${m.model.slice(0, 33)}…` : m.model, pad, y, `400 14px ${mono}`, pal.ink);
			text(`${sharePercent(m.total || 0, totalTok)}%`, colMid - 120, y, `400 14px ${mono}`, pal.ink2, "right");
			text(compact(m.total), colMid - 36, y, `400 14px ${mono}`, pal.ink, "right");
			const barW = colMid - 36 - pad;
			rect(pad, y + 9, barW, 3, pal.ruleSoft);
			rect(pad, y + 9, Math.max(4, barW * ((m.total || 0) / maxModelTok)), 3, pal.accent);
		});

		rule(colMid, footY + 18, colMid, H - 34, pal.ruleSoft);
		const [rx, topProj] = [colMid + 36, (stats?.projects || [])[0]];
		text("RECORDS", rx, footY + 30, `500 12px ${sans}`, pal.ink3);

		/** @type {readonly (readonly [string, string, string])[]} */
		const recPairs = [
			["STREAK", `${streakVal}d`, streakVal > 0 ? pal.accent : pal.ink], ["LONGEST", `${streaks?.longest ?? 0}d`, pal.ink],
			["BEST DAY", streaks?.bestDay ? `${compact(streaks.bestDay.total)} (${streaks.bestDay.date})` : "—", pal.ink],
			["TOP PROJECT", topProj ? `${topProj.project.slice(0, 18)} · ${compact(topProj.total)}` : "—", pal.ink],
		];

		recPairs.forEach(([label, val, color], idx) => {
			const [x, y] = [rx + (idx % 2) * 250, footY + 64 + Math.floor(idx / 2) * 66];
			text(label, x, y, `500 11px ${sans}`, pal.ink3);
			text(val, x, y + 24, `400 18px ${mono}`, color);
		});
	};

	return { renderFlexCard };
}
