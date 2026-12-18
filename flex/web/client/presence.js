// @ts-check
/// <reference path="./client.d.ts" />
/** @typedef {import("./client.d.ts").PresenceForm} PresenceForm */

export const renderPresence = () => {
	const presence = state?.presence;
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
export const renderPreview = (source) => {
	const presence = /** @type {PresenceForm} */ (/** @type {unknown} */ (readForm()));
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
	$("preview-verb").textContent = /** @type {Record<number, string>} */ ({ 0: "playing", 2: "listening to", 3: "watching", 5: "competing in" })[activityType] || "playing";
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
		if (shown.details && shown.details !== details) flash($("preview-details"));
		if (shown.state && shown.state !== stateLine) flash($("preview-state"));
	}
	shown = { details, state: stateLine };
};

export const elapsed = () => {
	const start = state?.presence?.startedAt || Date.now();
	const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	return `${h}:${String(m).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
};

export const renderChips = () => {
	const box = $("chips");
	box.textContent = "";
	/** @type {Array<{ name: string; description: string }>} */
	const varInfo = state?.varInfo ?? [];
	const info = new Map(varInfo.map((entry) => /** @type {[string, string]} */ ([entry.name, entry.description])));
	const names = [...new Set([...varInfo.map((entry) => entry.name), ...Object.keys(state?.vars || {})])];
	for (const name of names) {
		const chip = el("button", "chip", `{{${name}}}`);
		chip.type = "button";
		chip.title = info.get(name) || `current value: ${state?.vars?.[name] ?? ""}`;
		chip.addEventListener("click", () => insert(`{{${name}}}`));
		box.append(chip);
	}
};

/** @param {string} text */
const insert = (text) => {
	const target = lastTarget && document.body.contains(lastTarget) ? lastTarget : $("details");
	const start = target.selectionStart ?? target.value.length;
	const end = target.selectionEnd ?? target.value.length;
	target.value = target.value.slice(0, start) + text + target.value.slice(end);
	target.focus();
	target.selectionStart = target.selectionEnd = start + text.length;
	edit();
	renderPreview("input");
};

export const readWidget = () => ({
	enabled: $("widget-enabled").checked,
	port: Number($("widget-port").value) || 8787,
	key: $("widget-key").value.trim(),
});

/** @param {unknown} widget */
export const writeWidgetForm = (widget) => {
	const data = /** @type {{ enabled?: boolean; port?: number; key?: string }} */ (widget ?? {});
	$("widget-enabled").checked = data.enabled === true;
	$("widget-port").value = String(data.port ?? 8787);
	$("widget-key").value = data.key || "";
};

export const renderWidget = () => {
	const widget = state?.widget;
	$("widget-url").value = widget?.url || "";
	const status = $("widget-status");
	if (!widget) status.textContent = "off";
	else if (!widget.enabled) status.textContent = "off";
	else if (widget.error) status.textContent = `error: ${widget.error}`;
	else if (widget.running) {
		const snapshotAt = widget.snapshotAt;
		status.textContent = snapshotAt ? `running · snapshot ${clock(snapshotAt)}` : "running · snapshot pending";
	}
	else status.textContent = "starting";
};
