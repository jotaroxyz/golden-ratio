// @ts-check
/** @import { FlexEnv, DashboardPage, ElementId } from "./client.js" */
import { clock, full, localDateKey } from "./format.js";
import { createStore } from "./state.js";
import { createApi } from "./api.js";
import { createUi } from "./ui.js";
import { createCard } from "./card.js";
import { createUsagePage } from "./charts.js";
import { createSessionsPage } from "./sessions.js";
import { createPresencePage } from "./presence.js";

/** @param {FlexEnv} env */
export function boot(env) {
	/** @param {unknown} error */
	const errorMessage = (error) => error instanceof Error ? error.message : String(error);

	const fragment = new env.URLSearchParams(env.location.hash.replace(/^#/, ""));
	/** @type {{ getItem(key: string): string | null; setItem(key: string, value: string): void } | null} */
	let tokenStorage = null;
	try {
		const candidate = /** @type {any} */ (env).sessionStorage ?? /** @type {any} */ (env.window).sessionStorage;
		if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") tokenStorage = candidate;
	} catch {}
	let token = fragment.get("token") || "";
	if (token) {
		try { tokenStorage?.setItem("flex.token", token); } catch {}
		fragment.delete("token");
		const remaining = fragment.toString();
		env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${remaining ? `#${remaining}` : ""}`);
	} else {
		try { token = tokenStorage?.getItem("flex.token") || ""; } catch {}
	}

	const store = createStore(env);
	const [ui, api] = [createUi(env, store), createApi(env, token)];
	const { $ } = ui;

	/** @param {unknown} error */
	const reportError = (error) => ui.setBar("error", errorMessage(error));

	/** @param {ElementId} id @param {(event: Event) => void} handler */
	const on = (id, handler) => $(id).addEventListener("click", handler);

	/** @param {(blob: Blob) => void} handle */
	const cardBlob = (handle) => $("card-canvas").toBlob((blob) => blob && handle(blob), "image/png");

	const card = createCard({ env, store, ui });
	let loadSequence = 0;
	/** @type {AbortController | undefined} */
	let stateController;
	let lastLoadedAt = 0;
	/** @type {Set<DashboardPage>} */
	const stalePages = new Set();
	const invalidateState = () => {
		loadSequence++;
		stateController?.abort();
		stateController = undefined;
	};
	const ctx = { env, store, ui, api, reportError, loadState, invalidateState };
	/** @type {DashboardPage[]} */
	const pages = [createUsagePage(ctx), createSessionsPage(ctx), createPresencePage(ctx)];

	/** @param {DashboardPage} page @param {boolean} firstLoad */
	const renderPage = (page, firstLoad) => {
		stalePages.delete(page);
		page.render(firstLoad);
	};

	async function loadState(keepForm = false) {
		stateController?.abort();
		const controller = new AbortController();
		stateController = controller;
		const request = ++loadSequence;
		const generation = store.editGeneration;
		let panel;
		try {
			panel = await api.state(controller.signal);
		} catch (error) {
			if (request !== loadSequence) return;
			throw error;
		} finally {
			if (stateController === controller) stateController = undefined;
		}
		if (request !== loadSequence) return;
		store.panel = panel;
		ui.renderChrome(panel);
		if (!keepForm && store.editGeneration === generation) {
			for (const page of pages) page.writeConfig?.(panel);
			store.dirtyFields.clear();
			store.dirty = false;
		}
		const firstLoad = !store.initialLoaded;
		store.initialLoaded = true;
		if (firstLoad) {
			stalePages.clear();
			for (const page of pages) page.render(true);
		} else {
			for (const [index, page] of pages.entries()) {
				if (index === store.currentPage) renderPage(page, false);
				else stalePages.add(page);
			}
		}
		ui.syncAllInks(false);
		$("cf-config").textContent = panel.meta?.configPath || "";
		$("cf-config").title = panel.meta?.cachePath ? `cache: ${panel.meta?.cachePath}` : "";
		$("cf-meta").textContent = `${full(panel.stats?.sessions || 0)} sessions · scanned ${clock(panel.stats?.updatedAt || Date.now())}`;
		lastLoadedAt = Date.now();
		if (!store.dirty) ui.setBar("hidden", "");
	}

	const save = async () => {
		if (store.saving) return;
		const generation = store.editGeneration;
		const dirtyKeys = new Set(store.dirtyFields.keys());
		/** @type {Record<string, Record<string, unknown>>} */
		const patch = {};
		for (const page of pages) {
			const config = page.readConfig?.();
			if (!config) continue;
			for (const [section, values] of Object.entries(config)) {
				if (!values || typeof values !== "object") continue;
				/** @type {Record<string, unknown>} */
				const leaves = {};
				for (const [key, value] of Object.entries(values)) {
					if (dirtyKeys.has(`${section}.${key}`)) leaves[key] = value;
				}
				if (Object.keys(leaves).length) patch[section] = leaves;
			}
		}
		store.saving = true;
		ui.setBar("dirty", "saving…");
		try {
			const result = await api.save({ patch });
			if (result.ok === false) throw new Error(result.error || "save failed");
			for (const [key, editedAt] of [...store.dirtyFields]) if (editedAt <= generation) store.dirtyFields.delete(key);
			store.saving = false;
			store.dirty = store.dirtyFields.size > 0 || store.editGeneration !== generation;
			if (!store.dirty) {
				await loadState();
				if (!store.dirty) {
					ui.setBar("saved", "saved");
					store.hideTimer = env.setTimeout(() => !store.dirty && !store.saving && ui.setBar("hidden", ""), 1200);
				}
			} else {
				ui.setBar("dirty", "unsaved changes");
			}
		} catch (error) {
			store.saving = false;
			reportError(error);
		}
	};

	/** @type {HTMLElement | null} */
	let cardReturnFocus = null;
	/** @returns {HTMLElement[]} */
	const cardFocusables = () => {
		const modal = $("card-modal");
		const selectors = ["button", "[href]", "input", "select", "textarea", "[tabindex]"];
		return /** @type {HTMLElement[]} */ ([...modal.querySelectorAll("*")].filter((node) => {
			const el = /** @type {HTMLElement} */ (node);
			if (el.hidden || /** @type {HTMLButtonElement} */ (el).disabled || el.getAttribute("tabindex") === "-1") return false;
			return selectors.some((selector) => el.matches(selector));
		}));
	};
	/** @param {boolean} inert */
	const setCardBackgroundInert = (inert) => {
		const app = /** @type {HTMLElement | null} */ (env.document.querySelector(".app"));
		if (app) app.inert = inert;
		$("savebar").inert = inert;
	};
	const openCardModal = () => {
		if (!store.panel?.stats || !$("card-modal").hidden) return;
		const active = /** @type {HTMLElement | null} */ (env.document.activeElement);
		cardReturnFocus = active && active !== env.document.body && active !== env.document.documentElement ? active : $("export-card");
		card.renderFlexCard();
		$("card-status").textContent = "";
		$("card-modal").hidden = false;
		setCardBackgroundInert(true);
		$("card-close").focus();
	};
	const closeCardModal = () => {
		const modal = $("card-modal");
		if (modal.hidden) return;
		modal.hidden = true;
		setCardBackgroundInert(false);
		const canvas = $("card-canvas");
		canvas.width = 0;
		canvas.height = 0;
		const returnTo = cardReturnFocus;
		cardReturnFocus = null;
		if (returnTo && env.document.body.contains(returnTo) && typeof returnTo.focus === "function") returnTo.focus();
	};
	/** @param {KeyboardEvent} event */
	const trapCardFocus = (event) => {
		event.preventDefault?.();
		const focusables = cardFocusables();
		if (!focusables.length) {
			const dialog = /** @type {HTMLElement | null} */ (env.document.querySelector(".modal"));
			dialog?.focus();
			return;
		}
		const active = /** @type {HTMLElement | null} */ (env.document.activeElement);
		const index = active ? focusables.indexOf(active) : -1;
		const next = event.shiftKey
			? (index <= 0 ? focusables.length - 1 : index - 1)
			: (index < 0 || index >= focusables.length - 1 ? 0 : index + 1);
		focusables[next]?.focus();
	};

	ui.configurePages(pages, (index) => {
		const page = pages[index];
		if (page && stalePages.has(page)) renderPage(page, false);
	});
	for (const page of pages) page.bind();
	ui.applyPage(store.currentPage, false);
	env.requestAnimationFrame(() => {
		$("pages").classList.add("ready");
		ui.syncAllInks(false);
	});

	on("nav-prev", () => ui.applyPage(store.currentPage - 1, true));
	on("nav-next", () => ui.applyPage(store.currentPage + 1, true));
	on("export-card", openCardModal);
	on("card-close", closeCardModal);
	on("card-modal", (event) => event.target === $("card-modal") && closeCardModal());
	on("card-download", () => cardBlob((blob) => {
		const url = env.URL.createObjectURL(blob);
		const link = Object.assign(env.document.createElement("a"), { href: url, download: `flex-card-${localDateKey()}.png` });
		link.click();
		env.setTimeout(() => env.URL.revokeObjectURL(url), 1000);
		$("card-status").textContent = "downloaded png";
	}));
	on("card-copy", () => cardBlob(async (blob) => {
		try {
			if (!env.navigator.clipboard || typeof env.ClipboardItem === "undefined") throw new Error("clipboard unsupported");
			await env.navigator.clipboard.write([new env.ClipboardItem({ "image/png": blob })]);
			$("card-status").textContent = "copied to clipboard";
		} catch {
			$("card-status").textContent = "clipboard unavailable — use download png";
		}
	}));
	on("save", () => void save());
	on("reload", () => void loadState(store.dirty).then(() => !store.dirty && ui.setBar("hidden", "")).catch(reportError));
	env.document.addEventListener("keydown", (event) => {
		const modalOpen = !$("card-modal").hidden;
		if (modalOpen && event.key === "Escape") {
			event.preventDefault?.();
			closeCardModal();
		} else if (modalOpen && event.key === "Tab") {
			trapCardFocus(event);
		} else if ((event.ctrlKey || event.metaKey) && event.key === "s") {
			event.preventDefault?.();
			void save();
		}
	});
	const refreshState = () => {
		if (env.document.hidden || store.dirty || store.saving || stateController || Date.now() - lastLoadedAt < 5000) return;
		void loadState().catch(() => {});
	};
	env.setInterval(refreshState, 30000);
	env.setInterval(() => !env.document.hidden && pages[store.currentPage]?.tick?.(), 1000);
	env.document.addEventListener("visibilitychange", () => { if (!env.document.hidden) refreshState(); });

	loadState().catch((error) => ui.setBar("error", `could not load: ${errorMessage(error)}`));
}
