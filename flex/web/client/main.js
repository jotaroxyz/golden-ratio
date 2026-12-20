// @ts-check
/** @import { FlexEnv } from "./client.js" */
import { boot } from "./app.js";

/** @param {FlexEnv} env */
export function start(env) {
	boot(env);
}

if (typeof globalThis.document !== "undefined") start(/** @type {any} */ (globalThis));
