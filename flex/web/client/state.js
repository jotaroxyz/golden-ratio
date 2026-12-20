// @ts-check
/** @import { PanelState, Period, SessionScopeId, ChartType, BreakdownView, FlexEnv } from "./client.js" */

export const CHART_TYPES = new Set(["bars", "cumulative", "heatmap", "rhythm"]);

/**
 * Owns all mutable dashboard state. Pages receive this object instead of
 * importing shared `let` bindings.
 * @param {FlexEnv} env
 */
export function createStore(env) {
	/** @type {ChartType} */
	let chartType = "bars";
	try {
		const stored = env.localStorage.getItem("flex.chartType");
		if (stored && CHART_TYPES.has(stored)) chartType = /** @type {ChartType} */ (stored);
	} catch {}
	return {
		/** @type {PanelState | null} */
		panel: null,
		currentPage: 0,
		/** @type {Period} */
		activePeriod: "allTime",
		/** @type {ChartType} */
		chartType,
		/** @type {BreakdownView} */
		breakdownView: "models",
		showAllModels: false,
		/** @type {SessionScopeId} */
		activeSessionScope: "allTime",
		/** @type {BreakdownView} */
		sessionBreakdownView: "projects",
		showAllSessionTools: false,
		expandedSessionId: "",
		initialLoaded: false,
		/** @type {HTMLInputElement | HTMLTextAreaElement | null} */
		lastTarget: null,
		dirty: false,
		saving: false,
		editGeneration: 0,
		shown: { details: "", state: "" },
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		hideTimer: undefined,
		heroAnim: { raf: 0, tokens: 0, cost: 0, initialized: false },
	};
}
