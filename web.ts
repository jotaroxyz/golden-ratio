import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";

const BODY_LIMIT = 256 * 1024;
const RESPONSE_HEADERS = {
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"x-frame-options": "DENY",
};

class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export const htmlHeaders = () => ({
	...RESPONSE_HEADERS,
	"content-type": "text/html; charset=utf-8",
	"content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
});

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

export function withLoopbackAuth(
	token: string,
	touch: () => void,
	handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>,
): RequestListener {
	async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		try {
			const peer = req.socket.remoteAddress;
			const url = new URL(req.url || "/", "http://127.0.0.1");
			if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer || "") || url.searchParams.get("token") !== token) {
				json(res, 403, { error: "forbidden" });
				req.resume();
				return;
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
	return (req, res) => { void serve(req, res); };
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

export function assembleHtmlPage(options: { html: string; styles: string[]; scripts: string[]; wrapIife: boolean }): () => string {
	const css = options.styles.map((path) => readFileSync(path, "utf8")).join("\n");
	const js = options.scripts.map((path) => readFileSync(path, "utf8")
		.replace(/^export\s+(?=(?:const|let|var|function|class)\b)/gm, "")
	).join("\n;\n");
	const script = options.wrapIife ? `(() => {\n"use strict";\n${js}\n})();` : js;
	const html = readFileSync(options.html, "utf8")
		.replace("/* __INLINE_CSS__ */", () => css)
		.replace("/* __INLINE_JS__ */", () => script.replace(/<\/script/gi, "<\\/script"));
	return () => html;
}

export function openBrowser(url: string): boolean {
	const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
	const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.on("error", () => {});
		child.unref();
		return child.pid !== undefined;
	} catch {
		return false;
	}
}
