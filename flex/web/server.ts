import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { assembleHtmlPage, htmlHeaders, idleShutdown, json, listenLoopback, readBody, withLoopbackAuth } from "../../web.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));
const STYLES = [fileURLToPath(new URL("./styles.css", import.meta.url))];
const script = (name: string, dependsOn: string[] = []) => ({
	path: fileURLToPath(new URL(`./client/${name}`, import.meta.url)),
	dependsOn,
});
const SCRIPTS = [
	script("format.js"),
	script("state.js", ["format.js"]),
	script("charts.js", ["format.js", "state.js"]),
	script("models.js", ["format.js", "state.js", "charts.js"]),
	script("sessions.js", ["format.js", "state.js"]),
	script("presence.js", ["format.js", "state.js"]),
	script("card.js", ["format.js", "state.js"]),
	script("app.js", ["format.js", "state.js", "charts.js", "models.js", "sessions.js", "presence.js", "card.js"]),
];

export type PanelDeps = {
	state: () => Promise<unknown>;
	save: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	source: (body: unknown) => Promise<{ ok: boolean; error?: string }>;
	widget?: (body: unknown) => Promise<{ ok: boolean; error?: string; key?: string }>;
	reconnect: () => void;
};

export type Panel = { url: string; close: () => void; closed: () => boolean };

type Route = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

export async function startPanel(deps: PanelDeps): Promise<Panel> {
	const token = randomUUID();
	const page = assembleHtmlPage({ html: PAGE, styles: STYLES, scripts: SCRIPTS });
	let closed = false;

	const close = () => {
		if (closed) return;
		closed = true;
		idle.stop();
		server.close();
		server.closeAllConnections();
	};
	const idle = idleShutdown(close);

	const pageRoute: Route = (_req, res) => {
		res.writeHead(200, htmlHeaders());
		res.end(page());
	};
	const routes: Record<string, Route> = {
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

	const server = createServer(
		withLoopbackAuth(token, idle.touch, async (req: IncomingMessage, res: ServerResponse, url: URL) => {
			const route = routes[`${req.method ?? ""} ${url.pathname}`];
			if (!route) {
				json(res, 404, { error: "not found" });
				return;
			}
			await route(req, res);
		}, { publicPaths: ["/", "/index.html"] }),
	);

	const port = await listenLoopback(server);
	idle.touch();
	return { url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(token)}`, close, closed: () => closed };
}
