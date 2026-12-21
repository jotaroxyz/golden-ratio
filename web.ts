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
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export const htmlHeaders = () => ({
	...RESPONSE_HEADERS,
	"content-type": "text/html; charset=utf-8",
	"content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
});

function tokenMatches(expected: string, candidate: string | undefined): boolean {
	if (!candidate) return false;
	const expectedBytes = Buffer.from(expected);
	const candidateBytes = Buffer.from(candidate);
	return expectedBytes.length === candidateBytes.length && timingSafeEqual(expectedBytes, candidateBytes);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
	const header = req.headers.cookie;
	if (!header) return undefined;
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		if (part.slice(0, index).trim() !== name) continue;
		try { return decodeURIComponent(part.slice(index + 1).trim()); }
		catch { return undefined; }
	}
	return undefined;
}

function sameOrigin(req: IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (!origin) return true;
	const host = req.headers.host;
	if (!host) return false;
	return origin === `http://${host}` || origin === `https://${host}`;
}

export function json(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body ?? null);
	res.writeHead(status, { ...RESPONSE_HEADERS, "content-type": "application/json; charset=utf-8" });
	res.end(text);
}

export function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => {
			if (size > limit) return;
			size += chunk.length;
			if (size > limit) {
				chunks.length = 0;
				reject(new HttpError(413, "request body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (size > limit) return;
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(new HttpError(400, "invalid JSON"));
			}
		});
		req.on("error", reject);
		req.on("aborted", () => reject(new HttpError(400, "request aborted")));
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
	const dot = file.lastIndexOf(".");
	const extension = dot < 0 ? "" : file.slice(dot).toLowerCase();
	const type = ASSET_TYPES[extension];
	if (!type) throw new Error(`unsupported page asset type: ${file}`);
	return type;
}

const STATIC_IMPORT = /(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g;

/**
 * Resolve the static import closure of one client module into page assets. Every referenced file
 * must exist (a missing module throws while the panel starts instead of 404ing in the browser),
 * and adding a module its importer reaches needs no manifest edit.
 */
export function staticModuleAssets(entry: { url: string; file: string }): PageAssetInput[] {
  const files = new Map<string, string>();
  const pending = [{ url: entry.url, file: entry.file }];
  while (pending.length) {
    const current = pending.pop()!;
    if (files.has(current.url)) continue;
    const body = readFileSync(current.file, "utf8");
    files.set(current.url, current.file);
    for (const match of body.matchAll(STATIC_IMPORT)) {
      const specifier = match[1] ?? match[2];
      if (!specifier?.startsWith(".")) continue;
      const url = posix.normalize(posix.join(posix.dirname(current.url), specifier));
      if (files.has(url)) continue;
      pending.push({ url, file: resolve(dirname(current.file), specifier) });
    }
  }
  return [...files].map(([url, file]) => ({ url, file }));
}

/**
 * Builds a page from an explicit asset manifest. Styles, classic scripts and
 * ES modules are all served as static files under /assets/; the page template
 * only swaps the named placeholders supplied by the caller.
 */
export function buildPage(options: {
	html: string;
	assets: readonly PageAssetInput[];
	replace?: Readonly<Record<string, string>>;
}): PageBundle {
	const assets = new Map<string, PageAsset>();
	for (const entry of options.assets) {
		if (!entry.url.startsWith(ASSET_PREFIX)) throw new Error(`page asset must live under ${ASSET_PREFIX}: ${entry.url}`);
		if (assets.has(entry.url)) throw new Error(`duplicate page asset: ${entry.url}`);
		if ("file" in entry) {
			assets.set(entry.url, { body: readFileSync(entry.file, "utf8"), type: assetType(entry.file) });
		} else {
			assets.set(entry.url, { body: entry.body, type: entry.type });
		}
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
	const cookieHeader = `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
	const publicPaths = new Set(options.publicPaths ?? []);
	async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		try {
			const peer = req.socket.remoteAddress;
			const url = new URL(req.url || "/", "http://127.0.0.1");
			if (!LOOPBACK_PEERS.has(peer ?? "") || !sameOrigin(req) || req.headers["sec-fetch-site"] === "cross-site") {
				json(res, 403, { error: "forbidden" });
				req.resume();
				return;
			}
			if (url.pathname.startsWith(ASSET_PREFIX)) {
				const asset = options.assets?.get(url.pathname);
				if (req.method !== "GET" || !asset) {
					json(res, 404, { error: "not found" });
					req.resume();
					return;
				}
				touch();
				res.writeHead(200, { ...RESPONSE_HEADERS, "content-type": asset.type });
				res.end(asset.body);
				return;
			}
			const publicPage = (req.method === "GET" || req.method === "HEAD") && publicPaths.has(url.pathname);
			if (!publicPage) {
				const authorization = req.headers.authorization ?? "";
				const bearer = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7) : undefined;
				const bearerValid = tokenMatches(token, bearer);
				const cookieValid = tokenMatches(token, readCookie(req, cookieName));
				if (!bearerValid && !cookieValid) {
					json(res, 403, { error: "forbidden" });
					req.resume();
					return;
				}
				if (bearerValid && !cookieValid) res.setHeader("set-cookie", cookieHeader);
			}
			touch();
			await handle(req, res, url);
		} catch (error) {
			if (res.destroyed || res.writableEnded) return;
			if (res.headersSent) {
				res.destroy();
				return;
			}
			const httpError = error instanceof HttpError ? error : undefined;
			json(res, httpError?.status ?? 500, {
				error: httpError?.message ?? "internal server error",
			});
		}
	}
	return (req, res) => {
		void serve(req, res).catch(() => {
			try { res.destroy(); } catch { /* the socket is already gone. */ }
		});
	};
}

export type PanelRoute = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void;

export interface LoopbackPanelOptions {
	page: PageBundle;
	/** GET/HEAD paths served without authentication. */
	publicPaths: readonly string[];
	/** Handlers keyed by "METHOD /path". */
	routes: Record<string, PanelRoute>;
	touch?: () => void;
	onClose?: () => void;
}

/** Serve one authenticated loopback page with a method/path route table. */
export async function listenPanel(options: LoopbackPanelOptions): Promise<{ readonly url: string; close(): void; closed(): boolean }> {
	const token = randomUUID();
	let closed = false;
	const server = createServer(withLoopbackAuth(
		token,
		options.touch ?? (() => {}),
		async (req, res, url) => {
			const route = options.routes[`${req.method ?? ""} ${url.pathname}`];
			if (!route) {
				json(res, 404, { error: "not found" });
				return;
			}
			await route(req, res, url);
		},
		{ publicPaths: options.publicPaths, assets: options.page.assets },
	));
	const close = () => {
		if (closed) return;
		closed = true;
		options.onClose?.();
		server.close();
		server.closeAllConnections();
	};
	const port = await listenLoopback(server);
	return { url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(token)}`, close, closed: () => closed };
}

export function listenLoopback(server: Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("panel did not bind a TCP port"));
				return;
			}
			server.unref();
			resolve(address.port);
		});
	});
}

export function idleShutdown(close: () => void, delay = 30 * 60 * 1000) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => { clearTimeout(timer); timer = undefined; };
	return {
		stop,
		touch: () => {
			stop();
			timer = setTimeout(close, delay);
			timer.unref();
		},
	};
}

export function openBrowser(url: string): boolean {
	const win = process.platform === "win32";
	const command = win ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
	const args = win ? ["url.dll,FileProtocolHandler", url] : [url];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.on("error", () => {});
		child.unref();
		return child.pid !== undefined;
	} catch {
		return false;
	}
}
