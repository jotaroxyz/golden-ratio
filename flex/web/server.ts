import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, idleShutdown, json, listenPanel, readBody, staticModuleAssets, type PanelRoute } from "../../web.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));
const STYLE = fileURLToPath(new URL("./styles.css", import.meta.url));
const MAIN = fileURLToPath(new URL("./client/main.js", import.meta.url));
type PageBundle = ReturnType<typeof buildPage>;
let cachedPage: PageBundle | undefined;
const pageBundle = (): PageBundle => (cachedPage ??= buildPage({
	html: PAGE,
	assets: [{ url: "/assets/flex/styles.css", file: STYLE }, ...staticModuleAssets({ url: "/assets/flex/main.js", file: MAIN })],
	replace: {
		__PAGE_STYLE__: "/assets/flex/styles.css",
		__PAGE_SCRIPT__: "/assets/flex/main.js",
	},
}));

export type PanelDeps = {
	state: () => Promise<unknown>;
	save: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	source: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	widget?: (body: unknown) => Promise<{ ok: boolean; error?: string; key?: string }>;
	reconnect: () => void;
};

export type Panel = { url: string; close: () => void; closed: () => boolean };

export async function startPanel(deps: PanelDeps): Promise<Panel> {
	const page = pageBundle();
	const pageRoute: PanelRoute = (_req, res) => {
		res.writeHead(200, htmlHeaders());
		res.end(page.html);
	};
	const routes: Record<string, PanelRoute> = {
		"GET /": pageRoute,
		"GET /index.html": pageRoute,
		"GET /api/state": async (_req, res) => { json(res, 200, await deps.state()); },
		"POST /api/config": async (req, res) => { json(res, 200, await deps.save(await readBody(req))); },
		"POST /api/source": async (req, res) => { json(res, 200, await deps.source(await readBody(req))); },
		"POST /api/widget": async (req, res) => {
			if (!deps.widget) {
				json(res, 501, { error: "not available" });
				return;
			}
			json(res, 200, await deps.widget(await readBody(req)));
		},
		"POST /api/reconnect": (_req, res) => {
			deps.reconnect();
			json(res, 200, { ok: true });
		},
	};

	const idle = idleShutdown(() => panel.close());
	const panel = await listenPanel({ page, publicPaths: ["/", "/index.html"], routes, touch: idle.touch, onClose: idle.stop });
	idle.touch();
	return panel;
}
