// @ts-check
/** @import { FlexEnv, DashboardPage } from '../client.js' */
/** @typedef {ReturnType<typeof import("../state.js").createStore>} Store */
/** @typedef {ReturnType<typeof import("../ui.js").createUi>} Ui */
import { createSessions } from "../sessions.js";

/**
 * @param {{ env: FlexEnv; store: Store; ui: Ui }} ctx
 * @returns {DashboardPage}
 */
export function createSessionsPage(ctx) {
	const { store, ui } = ctx;
	const sessions = createSessions(ctx);
	return {
		id: "sessions",
		label: "sessions",
		title: "Session statistics",
		hash: "#sessions",
		viewId: "page-sessions",
		render() {
			sessions.renderSessions();
		},
		bind() {
			for (const radio of ui.sessionBreakdownRadios) {
				radio.addEventListener("change", () => {
					if (!radio.checked) return;
					store.sessionBreakdownView = radio.value === "models" ? "models" : "projects";
					ui.syncSegInk(radio.closest(".seg"), true);
					sessions.renderSessionBreakdown();
				});
			}
			ui.$("session-tools-toggle").addEventListener("click", () => {
				store.showAllSessionTools = !store.showAllSessionTools;
				sessions.renderSessionTools();
			});
		},
	};
}
