// @ts-check
/** @import { PanelState, Period, SessionScopeId, ChartType, BreakdownView, FlexEnv, Store } from "./client.js" */

export const CHART_TYPES = new Set(["bars", "cumulative", "heatmap", "rhythm"]);

/** Owns all mutable dashboard state. Pages receive this object instead of importing shared `let` bindings.
 * @param {FlexEnv} env @returns {Store} */
export function createStore(env) {
	let chartType = /** @type {ChartType} */ ("bars");
	try {
		const stored = env.localStorage.getItem("flex.chartType");
		if (stored && CHART_TYPES.has(stored)) chartType = /** @type {ChartType} */ (stored);
	} catch {}
	return /** @type {Store} */ ({
		panel: null, currentPage: 0, activePeriod: "allTime", chartType, breakdownView: "models", showAllModels: false,
		activeSessionScope: "allTime", sessionBreakdownView: "projects", showAllSessionTools: false, expandedSessionId: "",
		initialLoaded: false, lastTarget: null, dirty: false, saving: false, editGeneration: 0, dirtyFields: new Map(),
		shown: { details: "", state: "" }, hideTimer: undefined, heroAnim: { raf: 0, tokens: 0, cost: 0, initialized: false },
	});
}
