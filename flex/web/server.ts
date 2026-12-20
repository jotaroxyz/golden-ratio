import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, idleShutdown, json, listenPanel, readBody, type PanelRoute } from "../../web.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));
const pageAsset = (name: string) => ({
	url: `/assets/flex/${name}`,
	file: fileURLToPath(new URL(name === "styles.css" ? "./styles.css" : `./client/${name}`, import.meta.url)),
});
const MODULES = [
	"main.js", "app.js", "api.js", "state.js", "ui.js", "metrics.js", "format.js",
	"charts.js", "models.js", "sessions.js", "presence.js", "card.js",
	"pages/usage.js", "pages/sessions.js", "pages/presence.js",
];

export type PanelDeps = {
	state: () => Promise<unknown>;
	save: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	source: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	widget?: (body: unknown) => Promise<{ ok: boolean; error?: string; key?: string }>;
	reconnect: () => void;
};

export type Panel = { url: string; close: () => void; closed: () => boolean };

export async function startPanel(deps: PanelDeps): Promise<Panel> {
	const page = buildPage({
		html: PAGE,
		assets: [pageAsset("styles.css"), ...MODULES.map(pageAsset)],
		replace: {
			__PAGE_STYLE__: "/assets/flex/styles.css",
			__PAGE_SCRIPT__: "/assets/flex/main.js",
		},
	});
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
