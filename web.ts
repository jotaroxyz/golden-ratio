import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { dirname, posix, resolve } from "node:path";

const BODY_LIMIT = 256 * 1024;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ASSET_PREFIX = "/assets/";
const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const htmlHeaders = () => ({
  ...RESPONSE_HEADERS,
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
});

const tokenMatches = (expected: string, candidate: string | undefined): boolean =>
  !!candidate && Buffer.byteLength(expected) === Buffer.byteLength(candidate)
  && timingSafeEqual(Buffer.from(expected), Buffer.from(candidate));

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const value = new RegExp(`(?:^|;)\\s*${name}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1];
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value.trim());
  } catch {
    return undefined;
  }
}

const sameOrigin = (req: IncomingMessage): boolean =>
  !req.headers.origin || (!!req.headers.host && (req.headers.origin === `http://${req.headers.host}` || req.headers.origin === `https://${req.headers.host}`));

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...RESPONSE_HEADERS, "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body ?? null));
}

export function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    function cleanup(): void {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
    }
    function fail(error: Error, drain = false): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (drain) {
        chunks.length = 0;
        req.resume();
      }
      reject(error);
    }
    function onData(chunk: Buffer): void {
      size += chunk.length;
      if (size > limit) fail(new HttpError(413, "request body too large"), true);
      else chunks.push(chunk);
    }
    function onEnd(): void {
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        fail(new HttpError(400, "invalid JSON"));
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    }
    function onError(error: Error): void {
      fail(error);
    }
    function onAborted(): void {
      fail(new HttpError(400, "request aborted"));
    }
    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined && Number(contentLength) > limit) {
      fail(new HttpError(413, "request body too large"), true);
      return;
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

export type PageAsset = { body: string; type: string };

export type PageAssetInput =
  | { url: string; file: string }
  | { url: string; body: string; type: string };

export type PageBundle = {
  html: string;
  assets: ReadonlyMap<string, PageAsset>;
};

function assetType(file: string): string {
  const type = ASSET_TYPES[file.slice(file.lastIndexOf(".")).toLowerCase()];
  if (!type) throw new Error(`unsupported page asset type: ${file}`);
  return type;
}

const STATIC_IMPORT = /(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g;

/** Resolve one client module's static import closure; every referenced file must exist so a missing module fails panel startup instead of 404ing in the browser. */
export function staticModuleAssets(entry: { url: string; file: string }): PageAssetInput[] {
  const files = new Map<string, string>();
  const pending = [entry];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (files.has(current.url)) continue;
    files.set(current.url, current.file);
    for (const match of readFileSync(current.file, "utf8").matchAll(STATIC_IMPORT)) {
      const specifier = match[1] ?? match[2];
      const url = specifier?.startsWith(".") ? posix.normalize(posix.join(posix.dirname(current.url), specifier)) : "";
      if (url && !files.has(url)) pending.push({ url, file: resolve(dirname(current.file), specifier as string) });
    }
  }
  return [...files].map(([url, file]) => ({ url, file }));
}

/** Builds a page from an explicit asset manifest; styles, scripts and modules are static files under /assets/ and the template only swaps caller placeholders. */
export function buildPage(options: { html: string; assets: readonly PageAssetInput[]; replace?: Readonly<Record<string, string>> }): PageBundle {
  const assets = new Map<string, PageAsset>();
  for (const entry of options.assets) {
    if (!entry.url.startsWith(ASSET_PREFIX)) throw new Error(`page asset must live under ${ASSET_PREFIX}: ${entry.url}`);
    if (assets.has(entry.url)) throw new Error(`duplicate page asset: ${entry.url}`);
    assets.set(entry.url, "file" in entry
      ? { body: readFileSync(entry.file, "utf8"), type: assetType(entry.file) }
      : { body: entry.body, type: entry.type });
  }
  let html = readFileSync(options.html, "utf8");
  for (const [marker, value] of Object.entries(options.replace ?? {})) {
    if (!html.includes(marker)) throw new Error(`page template is missing ${marker}`);
    html = html.replaceAll(marker, value);
  }
  return { html, assets };
}

export type LoopbackAuthOptions = {
  /** GET/HEAD paths served without authentication (the static page shell). */
  publicPaths?: readonly string[];
  /** Explicit static assets served under /assets/. */
  assets?: ReadonlyMap<string, PageAsset>;
};

export function withLoopbackAuth(
  token: string,
  touch: () => void,
  handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>,
  options: LoopbackAuthOptions = {},
): RequestListener {
  const cookieName = `panel_${createHash("sha256").update(token).digest("hex").slice(0, 12)}`;
  function deny(req: IncomingMessage, res: ServerResponse, status: number, error: string): void {
    json(res, status, { error });
    req.resume();
  }
  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? "") || !sameOrigin(req) || req.headers["sec-fetch-site"] === "cross-site") {
        return deny(req, res, 403, "forbidden");
      }
      if (url.pathname.startsWith(ASSET_PREFIX)) {
        const asset = options.assets?.get(url.pathname);
        if (req.method !== "GET" || !asset) return deny(req, res, 404, "not found");
        touch();
        res.writeHead(200, { ...RESPONSE_HEADERS, "content-type": asset.type });
        res.end(asset.body);
        return;
      }
      if (!((req.method === "GET" || req.method === "HEAD") && (options.publicPaths ?? []).includes(url.pathname))) {
        const bearerValid = tokenMatches(token, /^bearer (.*)$/i.exec(req.headers.authorization ?? "")?.[1]);
        const cookieValid = tokenMatches(token, readCookie(req, cookieName));
        if (!bearerValid && !cookieValid) return deny(req, res, 403, "forbidden");
        if (bearerValid && !cookieValid) res.setHeader("set-cookie", `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`);
      }
      touch();
      await handle(req, res, url);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(res, error instanceof HttpError ? error.status : 500, {
        error: error instanceof HttpError ? error.message : "internal server error",
      });
    }
  }
  return (req, res) => void serve(req, res).catch(() => {
    try {
      res.destroy();
    } catch { /* the socket is already gone. */ }
  });
}

export type PanelRoute = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void;

export interface LoopbackPanelOptions {
  page: PageBundle;
  publicPaths: readonly string[]; // GET/HEAD paths served without authentication.
  routes: Record<string, PanelRoute>; // Handlers keyed by "METHOD /path".
  touch?: () => void;
  onClose?: () => void;
}

/** Serve one authenticated loopback page with a method/path route table. */
export async function listenPanel(options: LoopbackPanelOptions) {
  const token = randomUUID();
  let closed = false;
  const server = createServer(withLoopbackAuth(token, options.touch ?? (() => {}), async (req, res, url) => {
    const route = options.routes[`${req.method ?? ""} ${url.pathname}`];
    return route ? await route(req, res, url) : void json(res, 404, { error: "not found" });
  }, { publicPaths: options.publicPaths, assets: options.page.assets }));
  function close() {
    if (closed) return;
    closed = true;
    server.close();
    server.closeAllConnections();
    options.onClose?.();
  }
  return {
    url: `http://127.0.0.1:${await listenLoopback(server)}/#token=${encodeURIComponent(token)}`,
    close,
    closed: () => closed,
  };
}

export function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("panel did not bind a TCP port"));
      server.unref();
      resolve(address.port);
    });
  });
}

export function idleShutdown(close: () => void, delay = 30 * 60 * 1000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop(): void {
    clearTimeout(timer);
    timer = undefined;
  }
  function touch(): void {
    stop();
    timer = setTimeout(close, delay).unref();
  }
  return { stop, touch };
}

export function openBrowser(url: string): boolean {
  const win = process.platform === "win32";
  try {
    const child = spawn(
      win ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open",
      win ? ["url.dll,FileProtocolHandler", url] : [url],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {}).unref();
    return child.pid !== undefined;
  } catch {
    return false;
  }
}
