import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, idleShutdown, listenPanel, readBody, staticModuleAssets, type PanelRoute } from "../../web.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));
const STYLE = fileURLToPath(new URL("./styles.css", import.meta.url));
const MAIN = fileURLToPath(new URL("./client/main.js", import.meta.url));
type PageBundle = ReturnType<typeof buildPage>;
type PageResponse = { page: PageBundle; headers: Record<string, string> };
let cachedPage: PageResponse | undefined;
const pageResponse = (): PageResponse => cachedPage ??= (() => {
	const page = buildPage({
		html: PAGE,
		assets: [{ url: "/assets/flex/styles.css", file: STYLE }, ...staticModuleAssets({ url: "/assets/flex/main.js", file: MAIN })],
		replace: { __PAGE_STYLE__: "/assets/flex/styles.css", __PAGE_SCRIPT__: "/assets/flex/main.js" },
	});
	return { page, headers: { ...htmlHeaders(), "content-length": String(Buffer.byteLength(page.html)) } };
})();

const JSON_HEADERS = {
	"cache-control": "no-store",
	"content-type": "application/json; charset=utf-8",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"x-frame-options": "DENY",
};
function json(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body ?? null);
	res.writeHead(status, { ...JSON_HEADERS, "content-length": String(Buffer.byteLength(text)) });
	res.end(text);
}

type ActionResponse = { ok: boolean; error?: string };
export type PanelDeps = {
	state: () => Promise<unknown>;
	save: (body: unknown) => Promise<ActionResponse>;
	source: (body: unknown) => Promise<ActionResponse>;
	widget?: (body: unknown) => Promise<ActionResponse & { key?: string }>;
	reconnect: () => void;
};

export type Panel = { url: string; close: () => void; closed: () => boolean };

export async function startPanel(deps: PanelDeps): Promise<Panel> {
	const { page, headers: pageHeaders } = pageResponse();
	const pageRoute: PanelRoute = (_req, res) => {
		res.writeHead(200, pageHeaders);
		res.end(page.html);
	};
	const routes: Record<string, PanelRoute> = {
		"GET /": pageRoute, "GET /index.html": pageRoute,
		"GET /api/state": async (_req, res) => json(res, 200, await deps.state()),
		"POST /api/config": async (req, res) => json(res, 200, await deps.save(await readBody(req))),
		"POST /api/source": async (req, res) => json(res, 200, await deps.source(await readBody(req))),
		"POST /api/widget": async (req, res) => {
			const widget = deps.widget;
			if (!widget) return void json(res, 501, { error: "not available" });
			json(res, 200, await widget(await readBody(req)));
		},
		"POST /api/reconnect": (_req, res) => {
			deps.reconnect();
			json(res, 200, { ok: true });
		},
	};

	const idle = idleShutdown(() => { void panel.close(); });
	const panel = await listenPanel({ page, publicPaths: ["/", "/index.html"], routes, touch: idle.touch, onClose: idle.stop });
	idle.touch();
	return panel;
}
