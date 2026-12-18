// @ts-check
/// <reference path="./client.d.ts" />

/** @param {unknown} error */
const errorMessage = (error) => error instanceof Error ? error.message : String(error);

/** @param {unknown} error */
const reportError = (error) => setBar("error", errorMessage(error));

/** @template {{ ok?: boolean; error?: string }} T @param {T} result @param {string} fallback @returns {T} */
const okResult = (result, fallback) => {
	if (result.ok === false) throw new Error(result.error || fallback);
	return result;
};

/** @param {(blob: Blob) => void} handle */
const cardBlob = (handle) => $("card-canvas").toBlob((blob) => { if (blob) handle(blob); }, "image/png");

export const loadState = async (keepForm = false) => {
		state = await api("/api/state");
		if (!keepForm) {
			writeForm(state?.config || {});
			writeWidgetForm(state?.widget || {});
			dirty = false;
		}
		const firstLoad = !initialLoaded;
		initialLoaded = true;
		renderLedger(false);
		renderChart(firstLoad);
		renderModels(firstLoad);
		renderSessions();
		renderSession();
		renderPresence();
		renderWidget();
		renderSource();
		renderChips();
		renderPreview("state");
		syncAllInks(false);
		$("cf-config").textContent = state?.meta?.configPath || "";
		$("cf-config").title = state?.meta?.cachePath ? `cache: ${state?.meta?.cachePath}` : "";
		$("cf-meta").textContent = `${full(state?.stats?.sessions || 0)} sessions · scanned ${clock(state?.stats?.updatedAt || Date.now())}`;
		if (!dirty) setBar("hidden", "");
	};

	const save = async () => {
		if (saving) return;
		const generation = editGeneration;
		saving = true;
		setBar("dirty", "saving…");
		try {
			const result = await api("/api/config", { presence: readForm(), widget: readWidget(), usage: state?.usage });
			okResult(result, "save failed");
			saving = false;
			if (editGeneration === generation) {
				dirty = false;
				await loadState();
				setBar("saved", "saved");
				hideTimer = setTimeout(() => { if (!dirty && !saving) setBar("hidden", ""); }, 1200);
			} else {
				dirty = true;
				setBar("dirty", "unsaved changes");
			}
		} catch (error) {
			saving = false;
			reportError(error);
		}
	};

	const onFieldEdit = () => {
		edit();
		renderPreview("input");
	};
	for (const field of fields) {
		field.addEventListener("input", onFieldEdit);
		field.addEventListener("change", onFieldEdit);
	}
	const widgetFieldIds = /** @type {("widget-enabled" | "widget-port" | "widget-key")[]} */ (["widget-enabled", "widget-port", "widget-key"]);
	const onWidgetEdit = () => edit();
	for (const id of widgetFieldIds) {
		$(id).addEventListener("input", onWidgetEdit);
		$(id).addEventListener("change", onWidgetEdit);
	}
	$("widget-url").addEventListener("click", () => $("widget-url").select());
	$("widget-regenerate").addEventListener("click", async () => {
		try {
			const result = okResult(await api("/api/widget", { action: "regenerate" }), "could not rotate the key");
			const key = result.key;
			if (key) $("widget-key").value = key;
			await loadState(dirty);
		} catch (error) {
			reportError(error);
		}
	});
	for (const radio of radios) {
		radio.addEventListener("change", () => {
			syncSegInk(radio.closest(".seg"), true);
			edit();
			renderPreview("input");
		});
	}
	const openCardModal = () => {
		if (!state?.stats) return;
		renderFlexCard();
		$("card-status").textContent = "";
		$("card-modal").hidden = false;
	};

	const closeCardModal = () => {
		$("card-modal").hidden = true;
	};

	for (const radio of chartTypeRadios) {
		radio.addEventListener("change", () => {
			if (!radio.checked) return;
			chartType = /** @type {"bars" | "cumulative" | "heatmap" | "rhythm"} */ (radio.value);
			try { localStorage.setItem("flex.chartType", chartType); } catch {}
			syncSegInk(radio.closest(".seg"), true);
			renderChart(true);
		});
	}
	for (const radio of breakdownRadios) {
		radio.addEventListener("change", () => {
			if (!radio.checked) return;
			breakdownView = /** @type {"models" | "projects"} */ (radio.value);
			showAllModels = false;
			syncSegInk(radio.closest(".seg"), true);
			renderModels(true);
		});
	}
	for (const radio of sessionBreakdownRadios) {
		radio.addEventListener("change", () => {
			if (!radio.checked) return;
			sessionBreakdownView = radio.value === "models" ? "models" : "projects";
			syncSegInk(radio.closest(".seg"), true);
			renderSessionBreakdown();
		});
	}
	$("session-tools-toggle").addEventListener("click", () => {
		showAllSessionTools = !showAllSessionTools;
		renderSessionTools();
	});
	$("export-card").addEventListener("click", openCardModal);
	$("card-close").addEventListener("click", closeCardModal);
	$("card-modal").addEventListener("click", (event) => {
		if (event.target === $("card-modal")) closeCardModal();
	});
	$("card-download").addEventListener("click", () => {
		cardBlob((blob) => {
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `flex-card-${localDateKey()}.png`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			$("card-status").textContent = "downloaded png";
		});
	});
	$("card-copy").addEventListener("click", () => {
		cardBlob(async (blob) => {
			try {
				if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("clipboard unsupported");
				await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
				$("card-status").textContent = "copied to clipboard";
			} catch {
				$("card-status").textContent = "clipboard unavailable — use download png";
			}
		});
	});
	for (const radio of sourceRadios) {
		radio.addEventListener("change", async () => {
			if (!radio.checked) return;
			syncSegInk(radio.closest(".seg"), true);
			try {
				const result = await api("/api/source", { source: radio.value });
				okResult(result, "could not switch source");
				await loadState(dirty);
			} catch (error) {
				reportError(error);
			}
		});
	}
	for (const target of targets) {
		target.addEventListener("focus", () => { lastTarget = target; });
	}
	$("models-toggle").addEventListener("click", () => {
		showAllModels = !showAllModels;
		renderModels(true);
	});
	window.addEventListener("resize", () => {
		syncAllInks(false);
		renderMix(false);
	});
	$("save").addEventListener("click", save);
	$("reload").addEventListener("click", async () => {
		try {
			await loadState(dirty);
			if (!dirty) setBar("hidden", "");
		} catch (error) {
			reportError(error);
		}
	});
	$("reconnect").addEventListener("click", async () => {
		try {
			await api("/api/reconnect", {});
			setTimeout(() => loadState(dirty).catch(() => {}), 1500);
		} catch (error) {
			reportError(error);
		}
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !$("card-modal").hidden) {
			closeCardModal();
			return;
		}
		if ((event.ctrlKey || event.metaKey) && event.key === "s") {
			event.preventDefault();
			save();
		}
	});
	const showElapsedEl = /** @type {HTMLInputElement | null} */ (document.querySelector('[data-key="showElapsed"]'));
	setInterval(() => {
		if (!document.hidden && !dirty && !saving) loadState().catch(() => {});
	}, 30000);
	setInterval(() => {
		if (!document.hidden && currentPage === 2 && showElapsedEl?.checked) $("preview-time").textContent = elapsed();
	}, 1000);
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden && !dirty) loadState().catch(() => {});
	});

	loadState().catch((error) => setBar("error", `could not load: ${errorMessage(error)}`));
