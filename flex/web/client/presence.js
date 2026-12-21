// @ts-check
/** @import { PageContext, DashboardPage, PresenceForm, WidgetForm } from "./client.js" */
import { clock } from "./format.js";

/** @type {Record<number, string>} */
const ACTIVITY_VERB = { 0: "playing", 2: "listening to", 3: "watching", 5: "competing in" };

/** @param {PageContext} ctx @returns {DashboardPage} */
export function createPresencePage(ctx) {
	const { env, store, ui } = ctx;
	const { $, el, substitute, flush, onRadios } = ui;
	const presenceFields = ui.editables.filter((entry) => entry.section === "presence");
	const scalarFields = presenceFields.filter((entry) => entry.key !== "buttons");

	/** @returns {PresenceForm} */
	const readForm = () => {
		const entries = scalarFields.map(({ element, key }) => [key, element.type === "checkbox" ? /** @type {HTMLInputElement} */ (element).checked : element.value]);
		const form = /** @type {Record<string, unknown>} */ (Object.fromEntries(entries));
		form.updateIntervalSec = Number(form.updateIntervalSec) || 20;
		form.activityType = Number(ui.radios.find((radio) => radio.checked)?.value) || 0;
		form.buttons = [{ label: $("btn1Label").value, url: $("btn1Url").value }, { label: $("btn2Label").value, url: $("btn2Url").value }]
			.filter((button) => button.label.trim() && button.url.trim());
		return /** @type {PresenceForm} */ (/** @type {unknown} */ (form));
	};

	/** @param {Partial<PresenceForm> | undefined} config */
	const writeForm = (config) => {
		const values = /** @type {Record<string, unknown>} */ (config ?? {});
		for (const { element, key } of scalarFields) {
			const value = values[key];
			if (element.type === "checkbox") /** @type {HTMLInputElement} */ (element).checked = value === true;
			else element.value = typeof value === "string" ? value : value == null ? "" : String(value);
		}
		for (const radio of ui.radios) radio.checked = String(values.activityType ?? 0) === radio.value;
		const buttons = Array.isArray(values.buttons) ? /** @type {Partial<PresenceForm["buttons"][number]>[]} */ (values.buttons) : [];
		const [first, second] = buttons;
		/** @type {readonly (readonly ["btn1Label" | "btn1Url" | "btn2Label" | "btn2Url", string | undefined])[]} */
		const buttonValues = [["btn1Label", first?.label], ["btn1Url", first?.url], ["btn2Label", second?.label], ["btn2Url", second?.url]];
		for (const [id, value] of buttonValues) $(id).value = value || "";
	};

	const showElapsed = /** @type {HTMLInputElement | undefined} */ (scalarFields.find((entry) => entry.key === "showElapsed")?.element);
	const renderPresence = () => {
		const presence = store.panel?.presence;
		const status = presence?.status || "off";
		Object.assign($("presence-pill"), { className: `pill ${status}`, title: presence?.error || "" });
		$("presence-text").textContent = `presence ${status}`;
		$("presence-error").textContent = presence?.error || "";
	};

	/** @param {HTMLElement} node */
	const flash = (node) => {
		node.classList.remove("flash");
		flush(node, "flash");
	};

	/** @param {string} source */
	const renderPreview = (source) => {
		const presence = readForm();
		/** @param {unknown} template */ const field = (template) => {
			const value = substitute(template);
			return value.length >= 2 ? value : "";
		};
		const [details, stateLine] = [field(presence.details), field(presence.state)];

		$("preview-details").textContent = details || "\u00a0";
		$("preview-state").textContent = stateLine || "\u00a0";
		$("preview-verb").textContent = ACTIVITY_VERB[Number(presence.activityType) || 0] || "playing";
		$("preview-time").textContent = presence.showElapsed ? elapsed() : "";

		const assetsBox = $("preview-assets");
		assetsBox.textContent = "";
		const [largeImg, smallImg] = [substitute(presence.largeImage, 256), substitute(presence.smallImage, 256)];
		if (largeImg) assetsBox.append(el("span", "preview-asset", `large: ${largeImg}`));
		if (smallImg) assetsBox.append(el("span", "preview-asset", `small: ${smallImg}`));

		const buttons = presence.buttons.map((button) => ({ label: substitute(button.label, 32), url: substitute(button.url, 512) }))
			.filter((button) => button.label && /^https?:\/\/\S+$/i.test(button.url)).slice(0, 2);

		const row = $("preview-buttons");
		row.replaceChildren(...buttons.map((button) => el("span", "", button.label)));
		row.style.display = buttons.length ? "flex" : "none";
		$("preview-empty").style.display = buttons.length || details || stateLine ? "none" : "block";
		const callout = presence.enabled && !presence.clientId.trim() ? [el("p", "callout", "presence stays off until you add a Discord application id.")] : [];
		$("client-callout").replaceChildren(...callout);

		if (source === "state") {
			if (store.shown.details && store.shown.details !== details) flash($("preview-details"));
			if (store.shown.state && store.shown.state !== stateLine) flash($("preview-state"));
		}
		store.shown = { details, state: stateLine };
	};

	const elapsed = () => {
		const seconds = Math.max(0, Math.floor((Date.now() - (store.panel?.presence?.startedAt || Date.now())) / 1000));
		return `${Math.floor(seconds / 3600)}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
	};

	const renderChips = () => {
		const box = $("chips");
		/** @type {Array<{ name: string; description: string }>} */
		const varInfo = store.panel?.varInfo ?? [];
		const info = new Map(varInfo.map((entry) => /** @type {[string, string]} */ ([entry.name, entry.description])));
		box.replaceChildren(...[...new Set([...varInfo.map((entry) => entry.name), ...Object.keys(store.panel?.vars || {})])].map((name) => {
			const chip = el("button", "chip", `{{${name}}}`);
			Object.assign(chip, { type: "button", title: info.get(name) || `current value: ${store.panel?.vars?.[name] ?? ""}` });
			chip.addEventListener("click", () => insert(`{{${name}}}`));
			return chip;
		}));
	};

	/** @param {string} text */
	const insert = (text) => {
		const target = store.lastTarget && env.document.body.contains(store.lastTarget) ? store.lastTarget : $("details");
		const [start, end] = [target.selectionStart ?? target.value.length, target.selectionEnd ?? target.value.length];
		target.value = target.value.slice(0, start) + text + target.value.slice(end);
		target.focus();
		const caret = start + text.length;
		Object.assign(target, { selectionStart: caret, selectionEnd: caret });
		ui.edit(ui.fieldOf(target)?.dirtyKey ?? "presence.details");
		renderPreview("input");
	};

	/** @returns {WidgetForm} */
	const readWidget = () => ({ enabled: $("widget-enabled").checked, port: Number($("widget-port").value) || 8787, key: $("widget-key").value.trim() });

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
		let status = "off";
		if (widget?.enabled) {
			status = widget.error ? `error: ${widget.error}`
				: widget.running ? (widget.snapshotAt ? `running · snapshot ${clock(widget.snapshotAt)}` : "running · snapshot pending")
				: "starting";
		}
		$("widget-status").textContent = status;
	};

	/** @param {Element} target @param {() => void} handler */
	const onEdit = (target, handler) => {
		for (const type of ["input", "change"]) target.addEventListener(type, handler);
	};

	return {
		id: "presence",
		label: "presence",
		title: "Discord rich presence",
		hash: "#presence",
		viewId: "page-presence",
		render() {
			for (const renderFn of [renderPresence, renderWidget, renderChips, () => renderPreview("state")]) renderFn();
		},
		bind() {
			for (const entry of ui.editables) {
				onEdit(entry.element, () => {
					ui.edit(entry.dirtyKey);
					if (entry.section === "presence") renderPreview("input");
				});
			}
			onRadios(ui.radios, (radio) => {
				ui.syncSegInk(radio.closest(".seg"), true);
				ui.edit("presence.activityType");
				renderPreview("input");
			});
			for (const target of ui.targets) target.addEventListener("focus", () => (store.lastTarget = target));
			$("widget-url").addEventListener("click", () => $("widget-url").select());
			/** @param {() => Promise<void>} work */
			const attempt = (work) => work().catch(ctx.reportError);
			$("widget-regenerate").addEventListener("click", () => attempt(async () => {
				const result = await ctx.api.widget({ action: "regenerate" });
				if (result.ok === false) throw new Error(result.error || "could not rotate the key");
				if (result.key) $("widget-key").value = result.key;
				await ctx.loadState(store.dirty);
			}));
			$("reconnect").addEventListener("click", () => attempt(async () => {
				await ctx.api.reconnect();
				env.setTimeout(() => void ctx.loadState(store.dirty).catch(() => {}), 1500);
			}));
		},
		writeConfig(panel) {
			writeForm(panel.config);
			writeWidgetForm(panel.widget);
		},
		readConfig() { return { presence: readForm(), widget: readWidget() }; },
		tick() {
			if (showElapsed?.checked) $("preview-time").textContent = elapsed();
		},
	};
}
