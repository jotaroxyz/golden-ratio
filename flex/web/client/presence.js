// @ts-check
/** @import { PageContext, DashboardPage, PresenceForm, WidgetForm } from "./client.js" */
import { clock } from "./format.js";

/** @type {Record<number, string>} */
const ACTIVITY_VERB = { 0: "playing", 2: "listening to", 3: "watching", 5: "competing in" };
const CLIENT_ID = /^\d{15,25}$/;

/** @param {unknown} value @returns {number | null} */
const optionalNumber = (value) => {
	if (typeof value !== "string" && typeof value !== "number") return null;
	const text = String(value).trim();
	if (!text) return null;
	const parsed = Number(text);
	return Number.isFinite(parsed) ? parsed : null;
};

/** @param {PageContext} ctx @returns {DashboardPage} */
export function createPresencePage(ctx) {
	const { env, store, ui } = ctx;
	const { $, el, substitute, flush, onRadios } = ui;
	const presenceFields = ui.editables.filter((entry) => entry.section === "presence");
	const scalarFields = presenceFields.filter((entry) => entry.key !== "buttons");
	const previewKeys = new Set(["details", "state", "showElapsed", "largeImage", "smallImage", "buttons", "enabled", "clientId"]);
	const preview = {
		details: /** @type {string | undefined} */ (undefined), state: /** @type {string | undefined} */ (undefined),
		verb: /** @type {string | undefined} */ (undefined), time: /** @type {string | undefined} */ (undefined),
		assets: /** @type {string | undefined} */ (undefined), buttons: /** @type {string | undefined} */ (undefined),
		empty: /** @type {string | undefined} */ (undefined), callout: /** @type {string | undefined} */ (undefined),
		clientInvalid: /** @type {boolean | undefined} */ (undefined),
	};
	let chipsSignature = "";

	/** @returns {PresenceForm} */
	const readForm = () => {
		const entries = scalarFields.map(({ element, key }) => [key, element.type === "checkbox" ? /** @type {HTMLInputElement} */ (element).checked : element.value]);
		const form = /** @type {Record<string, unknown>} */ (Object.fromEntries(entries));
		if (typeof form.clientId === "string") form.clientId = form.clientId.trim();
		form.updateIntervalSec = optionalNumber(form.updateIntervalSec);
		form.sessionSwitchIntervalSec = optionalNumber(form.sessionSwitchIntervalSec);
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
			if (element.type === "checkbox") {
				const input = /** @type {HTMLInputElement} */ (element);
				const next = value === true;
				if (input.checked !== next) input.checked = next;
			} else {
				const next = typeof value === "string" ? value : value == null ? "" : String(value);
				if (element.value !== next) element.value = next;
			}
		}
		for (const radio of ui.radios) {
			const next = String(values.activityType ?? 0) === radio.value;
			if (radio.checked !== next) radio.checked = next;
		}
		const buttons = Array.isArray(values.buttons) ? /** @type {Partial<PresenceForm["buttons"][number]>[]} */ (values.buttons) : [];
		const [first, second] = buttons;
		/** @type {readonly (readonly ["btn1Label" | "btn1Url" | "btn2Label" | "btn2Url", string | undefined])[]} */
		const buttonValues = [["btn1Label", first?.label], ["btn1Url", first?.url], ["btn2Label", second?.label], ["btn2Url", second?.url]];
		for (const [id, value] of buttonValues) {
			const next = value || "";
			const input = $(id);
			if (input.value !== next) input.value = next;
		}
	};

	const showElapsed = /** @type {HTMLInputElement | undefined} */ (scalarFields.find((entry) => entry.key === "showElapsed")?.element);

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

		if (preview.details !== details) {
			$("preview-details").textContent = details || "\u00a0";
			preview.details = details;
		}
		if (preview.state !== stateLine) {
			$("preview-state").textContent = stateLine || "\u00a0";
			preview.state = stateLine;
		}
		const verb = ACTIVITY_VERB[Number(presence.activityType) || 0] || "playing";
		if (preview.verb !== verb) {
			$("preview-verb").textContent = verb;
			preview.verb = verb;
		}
		const timeText = presence.showElapsed ? elapsed() : "";
		if (preview.time !== timeText) {
			$("preview-time").textContent = timeText;
			preview.time = timeText;
		}

		const [largeImg, smallImg] = [substitute(presence.largeImage, 256), substitute(presence.smallImage, 256)];
		const assetsKey = `${largeImg}\u0000${smallImg}`;
		if (preview.assets !== assetsKey) {
			const assetsBox = $("preview-assets");
			assetsBox.textContent = "";
			if (largeImg) assetsBox.append(el("span", "preview-asset", `large: ${largeImg}`));
			if (smallImg) assetsBox.append(el("span", "preview-asset", `small: ${smallImg}`));
			preview.assets = assetsKey;
		}

		const buttons = presence.buttons.map((button) => ({ label: substitute(button.label, 32), url: substitute(button.url, 512) }))
			.filter((button) => button.label && /^https?:\/\/\S+$/i.test(button.url)).slice(0, 2);
		const buttonsKey = buttons.map((button) => button.label).join("\u0000");
		if (preview.buttons !== buttonsKey) {
			const row = $("preview-buttons");
			row.replaceChildren(...buttons.map((button) => el("span", "", button.label)));
			row.style.display = buttons.length ? "flex" : "none";
			preview.buttons = buttonsKey;
		}
		const empty = buttons.length || details || stateLine ? "none" : "block";
		if (preview.empty !== empty) {
			$("preview-empty").style.display = empty;
			preview.empty = empty;
		}
		const enabled = Boolean(presence.enabled);
		const clientId = String(presence.clientId ?? "").trim();
		const validClientId = CLIENT_ID.test(clientId);
		const clientInvalid = clientId ? !validClientId : enabled;
		if (preview.clientInvalid !== clientInvalid) {
			$("clientId").setAttribute("aria-invalid", String(clientInvalid));
			preview.clientInvalid = clientInvalid;
		}
		const callout = enabled && !validClientId
			? (clientId ? "Discord application id must be 15–25 digits; presence stays off." : "presence stays off until you add a Discord application id.")
			: "";
		if (preview.callout !== callout) {
			$("client-callout").replaceChildren(...(callout ? [el("p", "callout", callout)] : []));
			preview.callout = callout;
		}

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
		const vars = store.panel?.vars || {};
		const info = new Map(varInfo.map((entry) => /** @type {[string, string]} */ ([entry.name, entry.description])));
		const names = [...new Set([...varInfo.map((entry) => entry.name), ...Object.keys(vars)])];
		const titles = names.map((name) => info.get(name) || `current value: ${vars[name] ?? ""}`);
		const signature = names.map((name, index) => `${name}\u0000${titles[index]}`).join("\u0001");
		if (signature === chipsSignature && box.children.length === names.length) return;
		chipsSignature = signature;
		box.replaceChildren(...names.map((name, index) => {
			const chip = /** @type {HTMLButtonElement} */ (el("button", "chip", `{{${name}}}`));
			Object.assign(chip, { type: "button", title: titles[index] || "" });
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
	const readWidget = () => /** @type {WidgetForm} */ (/** @type {unknown} */ ({
		enabled: $("widget-enabled").checked, port: optionalNumber($("widget-port").value), key: $("widget-key").value.trim(),
	}));

	/** @param {Partial<WidgetForm> | undefined} widget */
	const writeWidgetForm = (widget) => {
		const data = widget ?? {};
		const enabled = data.enabled === true;
		const enabledInput = $("widget-enabled");
		if (enabledInput.checked !== enabled) enabledInput.checked = enabled;
		const port = String(data.port ?? 8787);
		const portInput = $("widget-port");
		if (portInput.value !== port) portInput.value = port;
		const key = data.key || "";
		const keyInput = $("widget-key");
		if (keyInput.value !== key) keyInput.value = key;
	};

	const renderWidget = () => {
		const widget = store.panel?.widget;
		const url = widget?.url || "";
		const urlInput = $("widget-url");
		if (urlInput.value !== url) urlInput.value = url;
		let status = "off";
		if (widget?.enabled) {
			status = widget.error ? `error: ${widget.error}`
				: widget.running ? (widget.snapshotAt ? `running · snapshot ${clock(widget.snapshotAt)}` : "running · snapshot pending")
				: "starting";
		}
		const statusNode = $("widget-status");
		if (statusNode.textContent !== status) statusNode.textContent = status;
	};

	/** @param {Element} target @param {() => void} handler */
	const onEdit = (target, handler) => {
		target.addEventListener("input", handler);
	};

	return {
		id: "presence",
		label: "presence",
		title: "Discord rich presence",
		hash: "#presence",
		viewId: "page-presence",
		render() {
			for (const renderFn of [renderWidget, renderChips, () => renderPreview("state")]) renderFn();
		},
		bind() {
			for (const entry of ui.editables) {
				const feedsPreview = entry.section === "presence" && previewKeys.has(entry.key);
				onEdit(entry.element, () => {
					ui.edit(entry.dirtyKey);
					if (feedsPreview) renderPreview("input");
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
			if (!showElapsed?.checked) return;
			const timeText = elapsed();
			$("preview-time").textContent = timeText;
			preview.time = timeText;
		},
	};
}
