// @ts-check
/** @import { FlexEnv, DashboardPage, PresenceForm } from '../client.js' */
/** @typedef {ReturnType<typeof import("../state.js").createStore>} Store */
/** @typedef {ReturnType<typeof import("../ui.js").createUi>} Ui */
/** @typedef {ReturnType<typeof import("../api.js").createApi>} Api */
import { createPresence } from "../presence.js";

/**
 * @param {{ env: FlexEnv; store: Store; ui: Ui; api: Api; reportError: (error: unknown) => void; loadState: (keepForm?: boolean) => Promise<void> }} ctx
 * @returns {DashboardPage}
 */
export function createPresencePage(ctx) {
	const { env, store, ui } = ctx;
	const { $ } = ui;

	/** @returns {PresenceForm} */
	const readForm = () => {
		/** @type {Record<string, unknown>} */
		const form = {};
		for (const field of ui.fields) {
			const key = field.dataset.key;
			if (!key) continue;
			form[key] = field.type === "checkbox" ? field.checked : field.value;
		}
		form.updateIntervalSec = Number(form.updateIntervalSec) || 20;
		form.activityType = Number(ui.radios.find((radio) => radio.checked)?.value) || 0;
		form.buttons = [
			{ label: $("btn1Label").value, url: $("btn1Url").value },
			{ label: $("btn2Label").value, url: $("btn2Url").value },
		].filter((button) => button.label.trim() && button.url.trim());
		return /** @type {PresenceForm} */ (/** @type {unknown} */ (form));
	};

	/** @param {Partial<PresenceForm> | undefined} config */
	const writeForm = (config) => {
		const values = /** @type {Record<string, unknown>} */ (config ?? {});
		for (const field of ui.fields) {
			const key = field.dataset.key;
			if (!key) continue;
			const value = values[key];
			if (field.type === "checkbox") field.checked = value === true;
			else field.value = typeof value === "string" ? value : value == null ? "" : String(value);
		}
		for (const radio of ui.radios) radio.checked = String(values.activityType ?? 0) === radio.value;
		const rawButtons = values.buttons;
		const buttons = Array.isArray(rawButtons) ? /** @type {Partial<PresenceForm["buttons"][number]>[]} */ (rawButtons) : [];
		const [first, second] = buttons;
		$("btn1Label").value = first?.label || "";
		$("btn1Url").value = first?.url || "";
		$("btn2Label").value = second?.label || "";
		$("btn2Url").value = second?.url || "";
	};

	const presence = createPresence({ env, store, ui, readForm });
	const showElapsed = ui.fields.find((field) => field.dataset.key === "showElapsed");

	return {
		id: "presence",
		label: "presence",
		title: "Discord rich presence",
		hash: "#presence",
		viewId: "page-presence",
		render() {
			presence.renderPresence();
			presence.renderWidget();
			presence.renderChips();
			presence.renderPreview("state");
		},
		bind() {
			const onFieldEdit = () => {
				ui.edit();
				presence.renderPreview("input");
			};
			for (const field of ui.fields) {
				field.addEventListener("input", onFieldEdit);
				field.addEventListener("change", onFieldEdit);
			}
			for (const radio of ui.radios) {
				radio.addEventListener("change", () => {
					ui.syncSegInk(radio.closest(".seg"), true);
					ui.edit();
					presence.renderPreview("input");
				});
			}
			for (const target of ui.targets) {
				target.addEventListener("focus", () => { store.lastTarget = target; });
			}
			const widgetFieldIds = /** @type {("widget-enabled" | "widget-port" | "widget-key")[]} */ (["widget-enabled", "widget-port", "widget-key"]);
			const onWidgetEdit = () => ui.edit();
			for (const id of widgetFieldIds) {
				$(id).addEventListener("input", onWidgetEdit);
				$(id).addEventListener("change", onWidgetEdit);
			}
			$("widget-url").addEventListener("click", () => $("widget-url").select());
			$("widget-regenerate").addEventListener("click", async () => {
				try {
					const result = await ctx.api.widget({ action: "regenerate" });
					if (result.ok === false) throw new Error(result.error || "could not rotate the key");
					const key = result.key;
					if (key) $("widget-key").value = key;
					await ctx.loadState(store.dirty);
				} catch (error) {
					ctx.reportError(error);
				}
			});
			$("reconnect").addEventListener("click", async () => {
				try {
					await ctx.api.reconnect();
					env.setTimeout(() => { ctx.loadState(store.dirty).catch(() => {}); }, 1500);
				} catch (error) {
					ctx.reportError(error);
				}
			});
		},
		writeConfig(panel) {
			writeForm(panel.config);
			presence.writeWidgetForm(panel.widget);
		},
		readConfig() {
			return { presence: readForm(), widget: presence.readWidget() };
		},
		tick() {
			if (showElapsed?.checked) $("preview-time").textContent = presence.elapsed();
		},
	};
}
