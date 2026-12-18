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

	const server = createServer(
		withLoopbackAuth(token, idle.touch, async (req: IncomingMessage, res: ServerResponse, url: URL) => {
			if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
				res.writeHead(200, htmlHeaders());
				res.end(page());
				return;
			}
			if (req.method === "GET" && url.pathname === "/api/state") {
				json(res, 200, await deps.state());
				return;
			}
			if (req.method === "POST" && url.pathname === "/api/config") {
				json(res, 200, await deps.save(await readBody(req)));
				return;
			}
			if (req.method === "POST" && url.pathname === "/api/source") {
				json(res, 200, await deps.source(await readBody(req)));
				return;
			}
			if (req.method === "POST" && url.pathname === "/api/widget") {
				if (!deps.widget) {
					json(res, 501, { error: "not available" });
					return;
				}
				json(res, 200, await deps.widget(await readBody(req)));
				return;
			}
			if (req.method === "POST" && url.pathname === "/api/reconnect") {
				deps.reconnect();
				json(res, 200, { ok: true });
				return;
			}
			json(res, 404, { error: "not found" });
		}),
	);

	const port = await listenLoopback(server);
	idle.touch();
	return { url: `http://127.0.0.1:${port}/?token=${token}`, close, closed: () => closed };
}
