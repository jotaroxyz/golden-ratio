// @ts-check
/** @import { FlexEnv } from './client.js' */
/** @import { createStore } from './state.js' */
/** @typedef {ReturnType<typeof import("./ui.js").createUi>} Ui */
/** @typedef {import("../../usage-aggregate.ts").DaySummary} DaySummary */
/** @typedef {import("../../usage-aggregate.ts").DailyUsage} DailyUsage */
import { buildHeatmapSlots, compact, cost, full, grouped, heatmapLevel, localDateKey, num } from "./format.js";
import { sharePercent } from "./metrics.js";

/** @typedef {ReturnType<typeof createStore>} Store */

/**
 * @param {{ env: FlexEnv; store: Store; ui: Ui }} ctx
 */
export function createCard(ctx) {
	const { env, store, ui } = ctx;
	const { $ } = ui;

const renderFlexCard = () => {
		const canvas = $("card-canvas");
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		const W = 1200;
		const H = 630;
		const S = 2;
		canvas.width = W * S;
		canvas.height = H * S;
		ctx.scale(S, S);

		const sans = 'ui-sans-serif, "Segoe UI", system-ui, -apple-system, sans-serif';
		const mono = 'ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace';
		const stats = store.panel?.stats;
		const all = stats?.periods?.allTime || { total: 0, cost: 0, messages: 0, input: 0, cacheRead: 0 };
		const streaks = stats?.streaks;
		const pad = 56;

		const rootStyle = env.getComputedStyle(env.document.documentElement);
		/** @param {string} name @param {string} fallback */
		const cssVar = (name, fallback) => rootStyle.getPropertyValue(name).trim() || fallback;
		const pal = {
			bg: cssVar("--bg", "#0b0c0e"),
			accent: cssVar("--accent", "#d6a84e"),
			rule: cssVar("--rule", "#262a30"),
			ruleSoft: cssVar("--rule-soft", "#1c1f24"),
			ink: cssVar("--ink", "#e8e6e3"),
			ink2: cssVar("--ink-2", "#8a8f98"),
			ink3: cssVar("--ink-3", "#777d87"),
		};

		ctx.fillStyle = pal.bg;
		ctx.fillRect(0, 0, W, H);
		ctx.fillStyle = pal.accent;
		ctx.fillRect(0, 0, W, 3);
		ctx.strokeStyle = pal.rule;
		ctx.lineWidth = 1;
		ctx.strokeRect(0.5, 0.5, W - 1, H - 1);

		ctx.font = `600 22px ${mono}`;
		ctx.fillStyle = pal.accent;
		ctx.fillText("φ", pad, 56);
		ctx.font = `500 18px ${sans}`;
		ctx.fillStyle = pal.ink;
		ctx.fillText("flex", pad + 24, 55);

		const todayStr = localDateKey();
		const rightMeta = `${full(stats?.sessions || 0)} sessions · ${todayStr}`;
		ctx.font = `400 14px ${mono}`;
		ctx.fillStyle = pal.ink2;
		ctx.textAlign = "right";
		ctx.fillText(rightMeta, W - pad, 54);
		ctx.textAlign = "left";

		ctx.strokeStyle = pal.ruleSoft;
		ctx.beginPath();
		ctx.moveTo(pad, 78);
		ctx.lineTo(W - pad, 78);
		ctx.stroke();

		const heroText = compact(all.total);
		ctx.font = `400 84px ${mono}`;
		ctx.fillStyle = pal.ink;
		ctx.fillText(heroText, pad, 174);
		const heroW = ctx.measureText(heroText).width;

		ctx.font = `500 15px ${sans}`;
		ctx.fillStyle = pal.ink2;
		ctx.fillText("TOKENS", pad + heroW + 20, 172);

		const costText = all.total > 0 ? cost(all.cost) : "—";
		ctx.font = `500 22px ${mono}`;
		const costW = ctx.measureText(costText).width + 28;
		const badgeX = W - pad - costW;
		ctx.fillStyle = "rgba(214, 168, 78, 0.08)";
		ctx.fillRect(badgeX, 132, costW, 44);
		ctx.strokeStyle = "rgba(214, 168, 78, 0.35)";
		ctx.strokeRect(badgeX + 0.5, 132.5, costW - 1, 43);
		ctx.fillStyle = pal.accent;
		ctx.textAlign = "center";
		ctx.fillText(costText, badgeX + costW / 2, 161);
		ctx.textAlign = "left";

		const promptTok = num(all.input) + num(all.cacheRead);
		const cachePct = promptTok > 0 ? Math.round((num(all.cacheRead) / promptTok) * 100) : 0;
		const streakVal = streaks?.current ?? 0;
		const subParts = [
			`${grouped(all.total)} tokens all time`,
			`${full(all.messages || 0)} turns`,
			`${cachePct}% cached`,
			...(streakVal > 0 ? [`${streakVal}d streak`] : []),
		];
		ctx.font = `400 14px ${mono}`;
		ctx.fillStyle = pal.ink2;
		ctx.fillText(subParts.join("  ·  "), pad, 206);

		const yearDays = stats?.yearDays;
		/** @type {(DaySummary | DailyUsage)[]} */
		const calDays = yearDays?.length ? yearDays : (stats?.recentDays || []);
		const hmY = 238;
		if (calDays.length) {
			const maxVal = Math.max(1, ...calDays.map((d) => num(d.total)));
			const colors = ["#16191f", "rgba(214, 168, 78, 0.24)", "rgba(214, 168, 78, 0.46)", "rgba(214, 168, 78, 0.72)", pal.accent];
			const { slots, weeks } = buildHeatmapSlots(calDays);
			const gap = 4;
			const sq = Math.min(16, Math.floor(((W - pad * 2) - (weeks - 1) * gap) / weeks));
			const gridW = weeks * sq + (weeks - 1) * gap;
			const startX = pad;

			for (let i = 0; i < slots.length; i++) {
				const entry = slots[i];
				if (!entry) continue;
				const col = Math.floor(i / 7);
				const row = i % 7;
				const x = startX + col * (sq + gap);
				const y = hmY + row * (sq + gap);
				ctx.fillStyle = colors[heatmapLevel(num(entry.total), maxVal)] ?? pal.accent;
				ctx.beginPath();
				ctx.roundRect(x, y, sq, sq, 2);
				ctx.fill();
			}
			ctx.font = `400 11px ${mono}`;
			ctx.fillStyle = pal.ink3;
			ctx.fillText(calDays.length > 30 ? "LAST 12 MONTHS" : "LAST 30 DAYS", startX, hmY + 7 * (sq + gap) + 14);
			ctx.textAlign = "right";
			ctx.fillText(`${calDays.filter((d) => num(d.total) > 0).length}/${calDays.length} ACTIVE DAYS`, startX + gridW, hmY + 7 * (sq + gap) + 14);
			ctx.textAlign = "left";
		}

		const footY = 414;
		ctx.strokeStyle = pal.rule;
		ctx.beginPath();
		ctx.moveTo(pad, footY);
		ctx.lineTo(W - pad, footY);
		ctx.stroke();

		const colMid = pad + 560;
		ctx.font = `500 12px ${sans}`;
		ctx.fillStyle = pal.ink3;
		ctx.fillText("TOP MODELS", pad, footY + 30);

		const topModels = (stats?.models || []).slice(0, 3);
		const totalTok = Math.max(1, all.total);
		const maxModelTok = Math.max(1, ...topModels.map((m) => m.total || 0));
		topModels.forEach((m, idx) => {
			const y = footY + 62 + idx * 46;
			const name = m.model.length > 34 ? `${m.model.slice(0, 33)}…` : m.model;
			ctx.font = `400 14px ${mono}`;
			ctx.fillStyle = pal.ink;
			ctx.fillText(name, pad, y);
			ctx.textAlign = "right";
			ctx.fillStyle = pal.ink2;
			ctx.fillText(`${sharePercent(m.total || 0, totalTok)}%`, colMid - 120, y);
			ctx.fillStyle = pal.ink;
			ctx.fillText(compact(m.total), colMid - 36, y);
			ctx.textAlign = "left";
			const barW = colMid - 36 - pad;
			ctx.fillStyle = pal.ruleSoft;
			ctx.fillRect(pad, y + 9, barW, 3);
			ctx.fillStyle = pal.accent;
			ctx.fillRect(pad, y + 9, Math.max(4, barW * ((m.total || 0) / maxModelTok)), 3);
		});

		ctx.strokeStyle = pal.ruleSoft;
		ctx.beginPath();
		ctx.moveTo(colMid, footY + 18);
		ctx.lineTo(colMid, H - 34);
		ctx.stroke();

		const rx = colMid + 36;
		ctx.font = `500 12px ${sans}`;
		ctx.fillStyle = pal.ink3;
		ctx.fillText("RECORDS", rx, footY + 30);

		const topProj = (stats?.projects || [])[0];
		/** @type {readonly (readonly [string, string, string])[]} */
		const recPairs = [
			["STREAK", `${streakVal}d`, streakVal > 0 ? pal.accent : pal.ink],
			["LONGEST", `${streaks?.longest ?? 0}d`, pal.ink],
			["BEST DAY", streaks?.bestDay ? `${compact(streaks.bestDay.total)} (${streaks.bestDay.date})` : "—", pal.ink],
			["TOP PROJECT", topProj ? `${topProj.project.slice(0, 18)} · ${compact(topProj.total)}` : "—", pal.ink],
		];
		recPairs.forEach(([label, val, color], idx) => {
			const c = idx % 2;
			const r = Math.floor(idx / 2);
			const x = rx + c * 250;
			const y = footY + 64 + r * 66;
			ctx.font = `500 11px ${sans}`;
			ctx.fillStyle = pal.ink3;
			ctx.fillText(label, x, y);
			ctx.font = `400 18px ${mono}`;
			ctx.fillStyle = color;
			ctx.fillText(val, x, y + 24);
		});
	};

	return { renderFlexCard };
}
