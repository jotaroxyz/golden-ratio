import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, HttpError, idleShutdown, json, listenPanel, readBody, staticModuleAssets, type PanelRoute } from "../web.ts";
import type { EditorState, PromptConfig, PromptDocument } from "./model.ts";

export interface Editor {
  url: string;
  close(): void;
}

let editorPage: ReturnType<typeof buildPage> | undefined;
const CONFIG_BODY_LIMIT = 4 * 1024 * 1024;

const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const pageBundle = () => editorPage ??= buildPage({
  html: asset("./page.html"),
  assets: [
    { url: "/assets/system-prompt/styles.css", file: asset("./styles.css") },
    { url: "/assets/system-prompt/bootstrap.js", body: 'import("/assets/system-prompt/client.js");\n', type: "text/javascript; charset=utf-8" },
    ...staticModuleAssets({ url: "/assets/system-prompt/client.js", file: asset("./client.js") }),
  ],
  replace: { __PAGE_STYLE__: "/assets/system-prompt/styles.css", __PAGE_SCRIPT__: "/assets/system-prompt/bootstrap.js" },
});

export async function startEditor(deps: {
  state(): Promise<EditorState>;
  save(value: unknown): Promise<PromptDocument>;
  history(id: string): Promise<{ config: PromptConfig }>;
  onClose?(): void;
}): Promise<Editor> {
  const page = pageBundle();
  const routes: Record<string, PanelRoute> = {
    "GET /": (_req, res) => void res.writeHead(200, htmlHeaders()).end(page.html),
    "GET /api/state": async (_req, res) => json(res, 200, await deps.state()),
    "POST /api/config": async (req, res) => {
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > CONFIG_BODY_LIMIT) {
        req.resume();
        throw new HttpError(413, "request body too large");
      }
      json(res, 200, await deps.save(await readBody(req, CONFIG_BODY_LIMIT)));
    },
    "GET /api/history": async (_req, res, url) => json(res, 200, await deps.history(url.searchParams.get("id") ?? "")),
  };
  const idle = idleShutdown(() => { void panel.close().catch(() => undefined); });
  const panel = await listenPanel({ page, publicPaths: ["/"], routes, touch: idle.touch, onClose: () => {
    idle.stop();
    deps.onClose?.();
  } });
  idle.touch();
  return panel;
}
