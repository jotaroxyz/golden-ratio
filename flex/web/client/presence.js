// @ts-check
/** @import { FlexEnv, PresenceForm, WidgetForm } from './client.js' */
/** @import { createStore } from './state.js' */
/** @typedef {ReturnType<typeof import("./ui.js").createUi>} Ui */
import { clock } from "./format.js";

/** @typedef {ReturnType<typeof createStore>} Store */
/** @type {Record<number, string>} */
const ACTIVITY_VERB = { 0: "playing", 2: "listening to", 3: "watching", 5: "competing in" };

/**
 * @param {{ env: FlexEnv; store: Store; ui: Ui; readForm: () => PresenceForm }} ctx
 */
export function createPresence(ctx) {
	const { store, ui, readForm } = ctx;
	const { $, el, edit, substitute } = ui;

	const renderPresence = () => {
		const presence = store.panel?.presence;
		const status = presence?.status || "off";
		$("presence-pill").className = `pill ${status}`;
		$("presence-text").textContent = `presence ${status}`;
		$("presence-pill").title = presence?.error || "";
		$("presence-error").textContent = presence?.error || "";
	};

	/** @param {HTMLElement} node */
	const flash = (node) => {
		node.classList.remove("flash");
		void node.offsetWidth;
		node.classList.add("flash");
	};

	/** @param {string} source */
	const renderPreview = (source) => {
		const presence = readForm();
		/** @param {unknown} template */
		const field = (template) => {
			const value = substitute(template);
			return value.length >= 2 ? value : "";
		};
		const details = field(presence.details);
		const stateLine = field(presence.state);
		$("preview-details").textContent = details || "\u00a0";
		$("preview-state").textContent = stateLine || "\u00a0";
		const activityType = Number(presence.activityType) || 0;
		$("preview-verb").textContent = ACTIVITY_VERB[activityType] || "playing";
		$("preview-time").textContent = presence.showElapsed ? elapsed() : "";

		const assetsBox = $("preview-assets");
		assetsBox.textContent = "";
		const largeImg = substitute(presence.largeImage, 256);
		const smallImg = substitute(presence.smallImage, 256);
		if (largeImg) assetsBox.append(el("span", "preview-asset", `large: ${largeImg}`));
		if (smallImg) assetsBox.append(el("span", "preview-asset", `small: ${smallImg}`));

		const presenceButtons = presence.buttons;
		const buttons = presenceButtons
			.map((button) => ({ label: substitute(button.label, 32), url: substitute(button.url, 512) }))
			.filter((button) => button.label && /^https?:\/\/\S+$/i.test(button.url))
			.slice(0, 2);
		const row = $("preview-buttons");
		row.textContent = "";
		for (const button of buttons) row.append(el("span", "", button.label));
		row.style.display = buttons.length ? "flex" : "none";
		$("preview-empty").style.display = buttons.length || details || stateLine ? "none" : "block";

		const callout = $("client-callout");
		callout.textContent = "";
		if (presence.enabled && !presence.clientId.trim()) callout.append(el("p", "callout", "presence stays off until you add a Discord application id."));

		if (source === "state") {
			if (store.shown.details && store.shown.details !== details) flash($("preview-details"));
			if (store.shown.state && store.shown.state !== stateLine) flash($("preview-state"));
		}
		store.shown = { details, state: stateLine };
	};

	const elapsed = () => {
		const start = store.panel?.presence?.startedAt || Date.now();
		const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
		const h = Math.floor(seconds / 3600);
		const m = Math.floor((seconds % 3600) / 60);
		return `${h}:${String(m).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
	};

	const renderChips = () => {
		const box = $("chips");
		box.textContent = "";
		/** @type {Array<{ name: string; description: string }>} */
		const varInfo = store.panel?.varInfo ?? [];
		const info = new Map(varInfo.map((entry) => /** @type {[string, string]} */ ([entry.name, entry.description])));
		const names = [...new Set([...varInfo.map((entry) => entry.name), ...Object.keys(store.panel?.vars || {})])];
		for (const name of names) {
			const chip = el("button", "chip", `{{${name}}}`);
			chip.type = "button";
			chip.title = info.get(name) || `current value: ${store.panel?.vars?.[name] ?? ""}`;
			chip.addEventListener("click", () => insert(`{{${name}}}`));
			box.append(chip);
		}
	};

	/** @param {string} text */
	const insert = (text) => {
		const target = store.lastTarget && ctx.env.document.body.contains(store.lastTarget) ? store.lastTarget : $("details");
		const start = target.selectionStart ?? target.value.length;
		const end = target.selectionEnd ?? target.value.length;
		target.value = target.value.slice(0, start) + text + target.value.slice(end);
		target.focus();
		target.selectionStart = target.selectionEnd = start + text.length;
		edit();
		renderPreview("input");
	};

	/** @returns {WidgetForm} */
	const readWidget = () => ({
		enabled: $("widget-enabled").checked,
		port: Number($("widget-port").value) || 8787,
		key: $("widget-key").value.trim(),
	});

	/** @param {Partial<WidgetForm> | undefined} widget */
	const writeWidgetForm = (widget) => {
		const data = widget ?? {};
		$("widget-enabled").checked = data.enabled === true;
		$("widget-port").value = String(data.port ?? 8787);
		$("widget-key").value = data.key || "";
	};

	const renderWidget = () => {
		const widget = store.panel?.widget;
		$("widget-url").value = widget?.url || "";
		const snapshotAt = widget?.snapshotAt;
		$("widget-status").textContent = !widget || !widget.enabled
			? "off"
			: widget.error
				? `error: ${widget.error}`
				: widget.running
					? (snapshotAt ? `running · snapshot ${clock(snapshotAt)}` : "running · snapshot pending")
					: "starting";
	};

	return { renderPresence, renderPreview, elapsed, renderChips, readWidget, writeWidgetForm, renderWidget };
}
