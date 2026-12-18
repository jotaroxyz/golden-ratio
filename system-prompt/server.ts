import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { assembleHtmlPage, htmlHeaders, json, listenLoopback, readBody, withLoopbackAuth } from "../web.ts";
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
  const page = assembleHtmlPage({
    html: asset("./page.html"),
    styles: [asset("./styles.css")],
    scripts: [{ path: asset("./engine.js") }, { path: asset("./client.js"), dependsOn: ["engine.js"] }],
  });
  const token = randomUUID();
  let closed = false;
  const server = createServer(withLoopbackAuth(token, () => {}, async (req, res, url) => {
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, htmlHeaders());
        res.end(page());
      } else if (req.method === "GET" && url.pathname === "/api/state") {
        json(res, 200, await deps.state());
      } else if (req.method === "POST" && url.pathname === "/api/config") {
        json(res, 200, await deps.save(await readBody(req, 4 * 1024 * 1024)));
      } else if (req.method === "GET" && url.pathname === "/api/history") {
        json(res, 200, await deps.history(url.searchParams.get("id") ?? ""));
      } else {
        json(res, 404, { error: "not found" });
      }
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      json(res, error.status, { error: error.message });
    }
  }));
  const port = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    close() {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}
