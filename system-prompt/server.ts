import { fileURLToPath } from "node:url";
import { buildPage, htmlHeaders, idleShutdown, json, listenPanel, readBody, staticModuleAssets, type PanelRoute } from "../web.ts";
import type { EditorState, PromptConfig, PromptDocument } from "./model.ts";

export interface Editor {
  url: string;
  close(): void;
}

let editorPage: ReturnType<typeof buildPage> | undefined;

function pageBundle(): ReturnType<typeof buildPage> {
  if (!editorPage) {
    const asset = (name: string) => fileURLToPath(new URL(name, import.meta.url));
    editorPage = buildPage({
      html: asset("./page.html"),
      assets: [
        { url: "/assets/system-prompt/styles.css", file: asset("./styles.css") },
        { url: "/assets/system-prompt/bootstrap.js", body: 'import("/assets/system-prompt/client.js");\n', type: "text/javascript; charset=utf-8" },
        ...staticModuleAssets({ url: "/assets/system-prompt/client.js", file: asset("./client.js") }),
      ],
      replace: {
        __PAGE_STYLE__: "/assets/system-prompt/styles.css",
        __PAGE_SCRIPT__: "/assets/system-prompt/bootstrap.js",
      },
    });
  }
  return editorPage;
}

export async function startEditor(deps: {
  state(): Promise<EditorState>;
  save(value: unknown): Promise<PromptDocument>;
  history(id: string): Promise<{ config: PromptConfig }>;
}): Promise<Editor> {
  const page = pageBundle();
  const routes: Record<string, PanelRoute> = {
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
  const idle = idleShutdown(() => panel.close());
  const panel = await listenPanel({ page, publicPaths: ["/"], routes, touch: idle.touch, onClose: idle.stop });
  idle.touch();
  return panel;
}
