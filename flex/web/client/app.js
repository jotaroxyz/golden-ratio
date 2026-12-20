// @ts-check
/** @import { FlexEnv, DashboardPage } from "./client.js" */
import { clock, full, localDateKey } from "./format.js";
import { createStore } from "./state.js";
import { createApi } from "./api.js";
import { createUi } from "./ui.js";
import { createCard } from "./card.js";
import { createUsagePage } from "./pages/usage.js";
import { createSessionsPage } from "./pages/sessions.js";
import { createPresencePage } from "./pages/presence.js";

/**
 * @param {FlexEnv} env
 */
export function boot(env) {
	/** @param {unknown} error */
	const errorMessage = (error) => error instanceof Error ? error.message : String(error);

	const fragment = new env.URLSearchParams(env.location.hash.replace(/^#/, ""));
	const token = fragment.get("token") || "";
	if (token) {
		fragment.delete("token");
		const remaining = fragment.toString();
		env.history.replaceState(null, "", `${env.location.pathname}${env.location.search}${remaining ? `#${remaining}` : ""}`);
	}

	const store = createStore(env);
	const ui = createUi(env, store);
	const api = createApi(env, token);
	const { $ } = ui;

	/** @param {unknown} error */
	const reportError = (error) => ui.setBar("error", errorMessage(error));

	/** @template {{ ok?: boolean; error?: string }} T @param {T} result @param {string} fallback @returns {T} */
	const okResult = (result, fallback) => {
		if (result.ok === false) throw new Error(result.error || fallback);
		return result;
	};

	/** @param {(blob: Blob) => void} handle */
	const cardBlob = (handle) => $("card-canvas").toBlob((blob) => { if (blob) handle(blob); }, "image/png");

	const card = createCard({ env, store, ui });
	const ctx = { env, store, ui, api, reportError, loadState };
	/** @type {DashboardPage[]} */
	const pages = [createUsagePage(ctx), createSessionsPage(ctx), createPresencePage(ctx)];

	async function loadState(keepForm = false) {
		const panel = store.panel = await api.state();
		if (!keepForm) {
			for (const page of pages) page.writeConfig?.(panel);
			store.dirty = false;
		}
		const firstLoad = !store.initialLoaded;
		store.initialLoaded = true;
		for (const page of pages) page.render(firstLoad);
		ui.syncAllInks(false);
		$("cf-config").textContent = panel.meta?.configPath || "";
		$("cf-config").title = panel.meta?.cachePath ? `cache: ${panel.meta?.cachePath}` : "";
		$("cf-meta").textContent = `${full(panel.stats?.sessions || 0)} sessions · scanned ${clock(panel.stats?.updatedAt || Date.now())}`;
		if (!store.dirty) ui.setBar("hidden", "");
	}

	const save = async () => {
		if (store.saving) return;
		const generation = store.editGeneration;
		store.saving = true;
		ui.setBar("dirty", "saving…");
		try {
			const payload = { usage: store.panel?.usage };
			for (const page of pages) Object.assign(payload, page.readConfig?.());
			const result = await api.save(payload);
			okResult(result, "save failed");
			store.saving = false;
			if (store.editGeneration === generation) {
				store.dirty = false;
				await loadState();
				ui.setBar("saved", "saved");
				store.hideTimer = env.setTimeout(() => { if (!store.dirty && !store.saving) ui.setBar("hidden", ""); }, 1200);
			} else {
				store.dirty = true;
				ui.setBar("dirty", "unsaved changes");
			}
		} catch (error) {
			store.saving = false;
			reportError(error);
		}
	};

	const openCardModal = () => {
		if (!store.panel?.stats) return;
		card.renderFlexCard();
		$("card-status").textContent = "";
		$("card-modal").hidden = false;
	};
	const closeCardModal = () => {
		$("card-modal").hidden = true;
	};

	ui.configurePages(pages);
	for (const page of pages) page.bind();
	ui.applyPage(store.currentPage, false);
	env.requestAnimationFrame(() => {
		$("pages").classList.add("ready");
		ui.syncAllInks(false);
	});
	$("nav-prev").addEventListener("click", () => ui.applyPage(store.currentPage - 1, true));
	$("nav-next").addEventListener("click", () => ui.applyPage(store.currentPage + 1, true));

	$("export-card").addEventListener("click", openCardModal);
	$("card-close").addEventListener("click", closeCardModal);
	$("card-modal").addEventListener("click", (event) => {
		if (event.target === $("card-modal")) closeCardModal();
	});
	$("card-download").addEventListener("click", () => {
		cardBlob((blob) => {
			const url = env.URL.createObjectURL(blob);
			const link = env.document.createElement("a");
			link.href = url;
			link.download = `flex-card-${localDateKey()}.png`;
			link.click();
			env.setTimeout(() => env.URL.revokeObjectURL(url), 1000);
			$("card-status").textContent = "downloaded png";
		});
	});
	$("card-copy").addEventListener("click", () => {
		cardBlob(async (blob) => {
			try {
				if (!env.navigator.clipboard || typeof env.ClipboardItem === "undefined") throw new Error("clipboard unsupported");
				await env.navigator.clipboard.write([new env.ClipboardItem({ "image/png": blob })]);
				$("card-status").textContent = "copied to clipboard";
			} catch {
				$("card-status").textContent = "clipboard unavailable — use download png";
			}
		});
	});
	$("save").addEventListener("click", () => { void save(); });
	$("reload").addEventListener("click", async () => {
		try {
			await loadState(store.dirty);
			if (!store.dirty) ui.setBar("hidden", "");
		} catch (error) {
			reportError(error);
		}
	});
	env.document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !$("card-modal").hidden) {
			closeCardModal();
			return;
		}
		if ((event.ctrlKey || event.metaKey) && event.key === "s") {
			event.preventDefault();
			void save();
		}
	});
	env.setInterval(() => {
		if (!env.document.hidden && !store.dirty && !store.saving) loadState().catch(() => {});
	}, 30000);
	env.setInterval(() => {
		if (!env.document.hidden) pages[store.currentPage]?.tick?.();
	}, 1000);
	env.document.addEventListener("visibilitychange", () => {
		if (!env.document.hidden && !store.dirty) loadState().catch(() => {});
	});

	loadState().catch((error) => ui.setBar("error", `could not load: ${errorMessage(error)}`));
}
