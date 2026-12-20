// @ts-check
/** @import { FlexEnv, ChartType, BreakdownView, DashboardPage } from '../client.js' */
/** @typedef {ReturnType<typeof import("../state.js").createStore>} Store */
/** @typedef {ReturnType<typeof import("../ui.js").createUi>} Ui */
/** @typedef {ReturnType<typeof import("../api.js").createApi>} Api */
import { createCharts } from "../charts.js";
import { createModels } from "../models.js";

/**
 * @param {{ env: FlexEnv; store: Store; ui: Ui; api: Api; reportError: (error: unknown) => void; loadState: (keepForm?: boolean) => Promise<void> }} ctx
 * @returns {DashboardPage}
 */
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
			for (const radio of ui.chartTypeRadios) {
				radio.addEventListener("change", () => {
					if (!radio.checked) return;
					store.chartType = /** @type {ChartType} */ (radio.value);
					try { env.localStorage.setItem("flex.chartType", store.chartType); } catch {}
					ui.syncSegInk(radio.closest(".seg"), true);
					charts.renderChart(true);
				});
			}
			for (const radio of ui.breakdownRadios) {
				radio.addEventListener("change", () => {
					if (!radio.checked) return;
					store.breakdownView = /** @type {BreakdownView} */ (radio.value);
					store.showAllModels = false;
					ui.syncSegInk(radio.closest(".seg"), true);
					models.renderModels(true);
				});
			}
			for (const radio of ui.sourceRadios) {
				radio.addEventListener("change", async () => {
					if (!radio.checked) return;
					ui.syncSegInk(radio.closest(".seg"), true);
					try {
						const result = await ctx.api.source({ source: radio.value });
						if (result.ok === false) throw new Error(result.error || "could not switch source");
						await ctx.loadState(store.dirty);
					} catch (error) {
						ctx.reportError(error);
					}
				});
			}
			$("models-toggle").addEventListener("click", () => {
				store.showAllModels = !store.showAllModels;
				models.renderModels(true);
			});
			env.window.addEventListener("resize", () => {
				ui.syncAllInks(false);
				charts.renderMix(false);
			});
			if (env.document.fonts) {
				env.document.fonts.ready.then(() => {
					ui.syncAllInks(false);
					charts.renderMix(false);
				});
			}
		},
	};
}
