// @ts-check
/** @import { FlexEnv, PanelStateResponse, SaveResponse, SourceResponse, WidgetResponse, ReconnectResponse } from "./client.js" */

/**
 * Loopback API client. Each endpoint has its own declared response shape.
 * @param {FlexEnv} env
 * @param {string} token
 */
export function createApi(env, token) {
	/**
	 * @template T
	 * @param {string} path
	 * @param {unknown} [body]
	 * @returns {Promise<T>}
	 */
	const request = async (path, body) => {
		/** @type {Record<string, string>} */
		const headers = token ? { Authorization: `Bearer ${token}` } : {};
		const init = body === undefined
			? { headers }
			: { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
		const response = await env.fetch(path, init);
		/** @type {unknown} */
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			const error = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "";
			throw new Error(error || `request failed (${response.status})`);
		}
		return /** @type {T} */ (data);
	};
	return {
		/** @returns {Promise<PanelStateResponse>} */
		state: () => request("/api/state"),
		/** @param {unknown} payload @returns {Promise<SaveResponse>} */
		save: (payload) => request("/api/config", payload),
		/** @param {unknown} payload @returns {Promise<SourceResponse>} */
		source: (payload) => request("/api/source", payload),
		/** @param {unknown} payload @returns {Promise<WidgetResponse>} */
		widget: (payload) => request("/api/widget", payload),
		/** @returns {Promise<ReconnectResponse>} */
		reconnect: () => request("/api/reconnect", {}),
	};
}
