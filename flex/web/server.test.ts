import assert from "node:assert/strict";
import { test } from "node:test";
import { startPanel, type PanelDeps } from "./server.ts";

const request = (input: string, init?: RequestInit) => fetch(input, { ...init, signal: AbortSignal.timeout(2000) });

const tokenOf = (panelUrl: string) =>
	new URLSearchParams(new URL(panelUrl).hash.replace(/^#/, "")).get("token") ?? "";

const bearer = (token: string, init: RequestInit = {}): RequestInit => ({
	...init,
	headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
});

const withPanel = async (overrides: Partial<PanelDeps> = {}) => {
	const calls: string[] = [];
	const deps: PanelDeps = {
		state: async () => ({ state: "ok" }),
		save: async () => ({ ok: true }),
		source: async () => ({ ok: true }),
		reconnect: () => { calls.push("reconnect"); },
		...overrides,
	};
	const panel = await startPanel(deps);
	const parsed = new URL(panel.url);
	const token = tokenOf(panel.url);
	const origin = parsed.origin;
	const route = (path: string) => `${origin}${path}`;
	const auth = (init: RequestInit = {}) => bearer(token, init);
	return { panel, parsed, origin, token, route, auth, calls };
};

test("panel serves registered routes behind bearer auth and supports HEAD", async () => {
	const saved: unknown[] = [];
	const sourced: unknown[] = [];
	const { panel, parsed, token, route, auth, calls } = await withPanel({
		save: async (body) => { saved.push(body); return { ok: true }; },
		source: async (body) => { sourced.push(body); return { ok: true }; },
	});
	assert.ok(token);
	assert.equal(parsed.searchParams.get("token"), null);
	assert.match(panel.url, /#token=/);
	try {
		for (const path of ["/", "/index.html"]) {
			const response = await request(route(path));
			assert.equal(response.status, 200, path);
			assert.match(response.headers.get("content-type") ?? "", /text\/html/);
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(response.headers.get("referrer-policy"), "no-referrer");
			assert.equal(response.headers.get("x-frame-options"), "DENY");
			const csp = response.headers.get("content-security-policy") ?? "";
			assert.match(csp, /default-src 'none'/);
			assert.match(csp, /script-src 'self'/);
			assert.match(csp, /style-src 'self'/);
			assert.doesNotMatch(csp, /unsafe-inline/);
			const html = await response.text();
			assert.doesNotMatch(html, /__PAGE_(?:STYLE|SCRIPT)__|__INLINE_(?:CSS|JS)__/);
			assert.doesNotMatch(html, /<style[\s>]/);
			const scriptTag = /<script\s+type="module"\s+src="([^"]+)"\s*><\/script>/.exec(html);
			assert.ok(scriptTag, "page must load its entry as an ES module asset");
			const entryPath = scriptTag[1] ?? "";
			assert.ok(entryPath.startsWith("/assets/"));
			const pending = [entryPath];
			const seen = new Set<string>();
			while (pending.length) {
				const assetPath = pending.pop() ?? "";
				if (seen.has(assetPath)) continue;
				seen.add(assetPath);
				const assetResponse = await request(route(assetPath));
				assert.equal(assetResponse.status, 200, assetPath);
				assert.match(assetResponse.headers.get("content-type") ?? "", /javascript/, assetPath);
				const source = await assetResponse.text();
				for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)\b[^\n]*?\bfrom\s+["'](\.\/[^"']+)["']/g)) {
					pending.push(new URL(match[1] ?? "", `http://127.0.0.1${assetPath}`).pathname);
				}
			}
			assert.ok(seen.size > 1, "entry module graph must resolve more than the entry itself");
			const styleTag = /<link\s+rel="stylesheet"\s+href="([^"]+)">/.exec(html);
			assert.ok(styleTag, "page must load styles as external assets");
			const stylePath = styleTag[1] ?? "";
			assert.ok(stylePath.startsWith("/assets/"));
			const styleResponse = await request(route(stylePath));
			assert.equal(styleResponse.status, 200);
			assert.match(styleResponse.headers.get("content-type") ?? "", /text\/css/);
		}
		assert.equal((await request(route("/api/state"))).status, 403);
		assert.equal((await request(route(`/api/state?token=${encodeURIComponent(token)}`))).status, 403, "tokens in URLs must not authenticate");
		assert.equal((await request(route("/api/state"), bearer("wrong"))).status, 403);
		assert.equal((await request(route("/api/config"), { method: "POST", body: "{}" })).status, 403);
		const state = await request(route("/api/state"), auth());
		assert.equal(state.status, 200);
		assert.equal(state.headers.get("set-cookie"), null, "panel tokens must not be persisted in host-wide cookies");
		assert.deepEqual(await state.json(), { state: "ok" });
		const pageHead = await request(route("/"), { method: "HEAD" });
		assert.equal(pageHead.status, 200);
		assert.match(pageHead.headers.get("content-type") ?? "", /text\/html/);
		assert.ok(Number(pageHead.headers.get("content-length")) > 0);
		assert.equal(await pageHead.text(), "");
		const stateHead = await request(route("/api/state"), auth({ method: "HEAD" }));
		assert.equal(stateHead.status, 200);
		assert.match(stateHead.headers.get("content-type") ?? "", /application\/json/);
		assert.equal(await stateHead.text(), "");
		assert.equal((await request(route("/api/state"), { method: "HEAD" })).status, 403);
		const styleHead = await request(route("/assets/flex/styles.css"), { method: "HEAD" });
		assert.equal(styleHead.status, 200);
		assert.match(styleHead.headers.get("content-type") ?? "", /text\/css/);
		assert.equal(await styleHead.text(), "");
		const config = await request(route("/api/config"), auth({ method: "POST", body: JSON.stringify({ a: 1 }) }));
		assert.equal(config.status, 200);
		assert.deepEqual(saved, [{ a: 1 }]);
		const source = await request(route("/api/source"), auth({ method: "POST", body: JSON.stringify({ b: 2 }) }));
		assert.equal(source.status, 200);
		assert.deepEqual(sourced, [{ b: 2 }]);
		const widget = await request(route("/api/widget"), auth({ method: "POST", body: "{}" }));
		assert.equal(widget.status, 501);
		const reconnect = await request(route("/api/reconnect"), auth({ method: "POST" }));
		assert.equal(reconnect.status, 200);
		assert.deepEqual(calls, ["reconnect"]);
	} finally {
		panel.close();
	}
	assert.equal(panel.closed(), true);
});

test("panel serves widget route when configured", async () => {
	const { panel, route, auth } = await withPanel({ widget: async () => ({ ok: true, key: "widget-key" }) });
	try {
		assert.equal((await request(route("/api/widget"), { method: "POST", body: "{}" })).status, 403);
		assert.equal((await request(route("/api/widget"), bearer("wrong", { method: "POST", body: "{}" }))).status, 403);
		const response = await request(route("/api/widget"), auth({ method: "POST", body: "{}" }));
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true, key: "widget-key" });
	} finally {
		panel.close();
	}
});

test("panel returns 404 promptly for prototype-key paths", async () => {
	const { panel, route, auth } = await withPanel();
	try {
		const paths = ["/constructor", "/__proto__", "/toString", "/hasOwnProperty", "/valueOf", "/prototype"];
		for (const path of paths) {
			for (const method of ["GET", "POST"]) {
				const init = method === "POST" ? { method } : undefined;
				const unauthenticated = await request(route(path), init);
				assert.equal(unauthenticated.status, 403, `${method} ${path} unauthenticated`);
				const response = await request(route(path), auth(init));
				assert.equal(response.status, 404, `${method} ${path}`);
				assert.deepEqual(await response.json(), { error: "not found" });
			}
		}
		for (const path of ["/missing", "/api/missing", "/api/state/extra"]) {
			const response = await request(route(path), auth());
			assert.equal(response.status, 404, path);
		}
	} finally {
		panel.close();
	}
});
