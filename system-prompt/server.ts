import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, json, listenLoopback, readBody, withLoopbackAuth } from "../web.ts";
import { ConfigError } from "./config.ts";
import type { EditorState, PromptConfig, PromptDocument } from "./model.ts";

export interface Editor {
  url: string;
  close(): void;
}

export async function startEditor(deps: {
  state(): Promise<EditorState>;
  save(value: unknown): Promise<PromptDocument>;
  history(id: string): Promise<{ config: PromptConfig }>;
}): Promise<Editor> {
  const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  const page = buildPage({
    html: asset("./page.html"),
    assets: [
      { url: "/assets/system-prompt/styles.css", file: asset("./styles.css") },
      { url: "/assets/system-prompt/bootstrap.js", body: 'import("/assets/system-prompt/client.js");\n', type: "text/javascript; charset=utf-8" },
      { url: "/assets/system-prompt/client.js", file: asset("./client.js") },
      { url: "/assets/system-prompt/engine.js", file: asset("./engine.js") },
    ],
    replace: {
      __PAGE_STYLE__: "/assets/system-prompt/styles.css",
      __PAGE_SCRIPT__: "/assets/system-prompt/bootstrap.js",
    },
  });
  const token = randomUUID();
  let closed = false;
  type Route = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;
  const routes: Record<string, Route> = {
    "GET /": (_req, res) => {
      res.writeHead(200, htmlHeaders());
      res.end(page.html);
    },
    "GET /api/state": async (_req, res) => {
      json(res, 200, await deps.state());
    },
    "POST /api/config": async (req, res) => {
      json(res, 200, await deps.save(await readBody(req, 4 * 1024 * 1024)));
    },
    "GET /api/history": async (_req, res, url) => {
      json(res, 200, await deps.history(url.searchParams.get("id") ?? ""));
    },
  };
  const server = createServer(withLoopbackAuth(token, () => {}, async (req, res, url) => {
    try {
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) await route(req, res, url);
      else json(res, 404, { error: "not found" });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      json(res, error.status, { error: error.message });
    }
  }, { publicPaths: ["/"], assets: page.assets }));
  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(token)}`,
    close() {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}
