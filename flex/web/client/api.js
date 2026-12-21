// @ts-check
/** @import { FlexEnv, PanelStateResponse, SaveResponse, SourceResponse, WidgetResponse, ReconnectResponse } from "./client.js" */

/** Loopback API client. Each endpoint has its own declared response shape.
 * @param {FlexEnv} env @param {string} token */
export function createApi(env, token) {
	/** @template T @param {string} path @param {unknown} [body] @param {AbortSignal} [signal] @returns {Promise<T>} */
	const request = async (path, body, signal) => {
		const headers = /** @type {Record<string, string>} */ (token ? { Authorization: `Bearer ${token}` } : {});
		/** @type {RequestInit} */
		const init = body === undefined ? { headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
		if (signal) init.signal = signal;
		const response = await env.fetch(path, init);
		/** @type {unknown} */
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			const message = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "";
			throw new Error(message || `request failed (${response.status})`);
		}
		return /** @type {T} */ (data);
	};

	return {
		/** @param {AbortSignal} [signal] @returns {Promise<PanelStateResponse>} */ state: (signal) => request("/api/state", undefined, signal),
		/** @param {unknown} payload @returns {Promise<SaveResponse>} */ save: (payload) => request("/api/config", payload),
		/** @param {unknown} payload @returns {Promise<SourceResponse>} */ source: (payload) => request("/api/source", payload),
		/** @param {unknown} payload @returns {Promise<WidgetResponse>} */ widget: (payload) => request("/api/widget", payload),
		/** @returns {Promise<ReconnectResponse>} */ reconnect: () => request("/api/reconnect", {}),
	};
}
