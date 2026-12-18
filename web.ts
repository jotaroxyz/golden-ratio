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

export type PageScript = {
	path: string;
	/** Earlier scripts (path or basename) that must be assembled before this one. */
	dependsOn?: readonly string[];
};

type ScriptToken = { value: string; start: number; end: number; depth: number };

const DECLARATION_KEYS = new Set(["const", "let", "var", "function", "class"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const REGEX_PREFIX_KEYWORDS = new Set(["return", "case", "throw", "else", "do", "typeof", "instanceof", "in", "of", "new", "delete", "void", "yield", "await"]);

function tokenizeScript(source: string): ScriptToken[] {
	const tokens: ScriptToken[] = [];
	const length = source.length;
	let i = 0;
	let braces = 0;
	let brackets = 0;
	let parens = 0;
	let previous = "";
	const depth = () => braces + brackets + parens;
	const skipLineComment = () => {
		i += 2;
		while (i < length && source.charAt(i) !== "\n") i++;
	};
	const skipBlockComment = () => {
		i += 2;
		while (i < length && !(source.charAt(i) === "*" && source.charAt(i + 1) === "/")) i++;
		i = Math.min(length, i + 2);
	};
	const skipString = (quote: string) => {
		i++;
		while (i < length) {
			const char = source.charAt(i++);
			if (char === "\\") i++;
			else if (char === quote) break;
		}
	};
	const skipRegex = () => {
		i++;
		let characterClass = false;
		while (i < length) {
			const char = source.charAt(i++);
			if (char === "\\") i++;
			else if (char === "[") characterClass = true;
			else if (char === "]") characterClass = false;
			else if (char === "/" && !characterClass) break;
		}
		while (i < length && /[a-z]/i.test(source.charAt(i))) i++;
	};
	const skipTemplate = () => {
		i++;
		while (i < length) {
			const char = source.charAt(i++);
			if (char === "\\") i++;
			else if (char === "`") return;
			else if (char === "$" && source.charAt(i) === "{") {
				i++;
				let nested = 1;
				while (i < length && nested > 0) {
					const next = source.charAt(i);
					if (next === "/" && source.charAt(i + 1) === "/") skipLineComment();
					else if (next === "/" && source.charAt(i + 1) === "*") skipBlockComment();
					else if (next === '"' || next === "'") skipString(next);
					else if (next === "`") skipTemplate();
					else if (next === "{") { nested++; i++; }
					else if (next === "}") { nested--; i++; }
					else i++;
				}
			}
		}
	};
	const regexAllowed = () => {
		if (!previous || previous === "literal" || previous === "number") return !previous;
		if (previous === ")" || previous === "]" || previous === "}") return false;
		if (IDENTIFIER.test(previous)) return REGEX_PREFIX_KEYWORDS.has(previous);
		return true;
	};
	while (i < length) {
		const char = source.charAt(i);
		if (char === "/" && source.charAt(i + 1) === "/") {
			skipLineComment();
			continue;
		}
		if (char === "/" && source.charAt(i + 1) === "*") {
			skipBlockComment();
			continue;
		}
		if (char === '"' || char === "'") {
			skipString(char);
			previous = "literal";
			continue;
		}
		if (char === "`") {
			skipTemplate();
			previous = "literal";
			continue;
		}
		if (char === "/") {
			if (regexAllowed()) {
				skipRegex();
				previous = "literal";
				continue;
			}
			tokens.push({ value: char, start: i, end: i + 1, depth: depth() });
			previous = char;
			i++;
			continue;
		}
		if (/\s/.test(char)) {
			i++;
			continue;
		}
		if (/[0-9]/.test(char)) {
			i++;
			while (i < length && /[\w.]/.test(source.charAt(i))) i++;
			previous = "number";
			continue;
		}
		if (/[A-Za-z_$]/.test(char)) {
			let end = i + 1;
			while (end < length && /[\w$]/.test(source.charAt(end))) end++;
			const value = source.slice(i, end);
			tokens.push({ value, start: i, end, depth: depth() });
			previous = value;
			i = end;
			continue;
		}
		if (char === "{" || char === "[" || char === "(") {
			tokens.push({ value: char, start: i, end: i + 1, depth: depth() });
			if (char === "{") braces++;
			else if (char === "[") brackets++;
			else parens++;
			previous = char;
			i++;
			continue;
		}
		if (char === "}" || char === "]" || char === ")") {
			if (char === "}") braces = Math.max(0, braces - 1);
			else if (char === "]") brackets = Math.max(0, brackets - 1);
			else parens = Math.max(0, parens - 1);
			tokens.push({ value: char, start: i, end: i + 1, depth: depth() });
			previous = char;
			i++;
			continue;
		}
		tokens.push({ value: char, start: i, end: i + 1, depth: depth() });
		previous = char;
		i++;
	}
	return tokens;
}

function startsStatement(source: string, token: ScriptToken, previous: ScriptToken | undefined): boolean {
	if (previous && previous.depth === 0 && (previous.value === ";" || previous.value === "export")) return true;
	if (previous && previous.depth === 0 && previous.value === "async" && token.value === "function") return true;
	const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
	return /^\s*$/.test(source.slice(lineStart, token.start));
}

function analyzeScript(source: string, label: string, declarations: Map<string, string>): string {
	const tokens = tokenizeScript(source);
	const removals: Array<[number, number]> = [];
	const add = (name: string) => {
		if (!IDENTIFIER.test(name)) return;
		const existing = declarations.get(name);
		if (existing) throw new Error(`duplicate top-level declaration "${name}" in ${label} (already declared in ${existing})`);
		declarations.set(name, label);
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token || token.depth !== 0) continue;
		if (token.value === "import") {
			let cursor = token.end;
			while (cursor < source.length && /\s/.test(source.charAt(cursor))) cursor++;
			const next = source.charAt(cursor);
			if (next !== "(" && next !== ".") throw new Error(`unstrippable module syntax "import" in ${label}`);
			continue;
		}
		if (token.value === "export") {
			const next = tokens[index + 1];
			const afterAsync = tokens[index + 2];
			const target = next && next.depth === 0 ? next.value : "";
			const asyncFunction = target === "async" && afterAsync !== undefined && afterAsync.depth === 0 && afterAsync.value === "function";
			const allowed = DECLARATION_KEYS.has(target) || asyncFunction;
			if (!allowed) throw new Error(`unstrippable module syntax "export ${target}" in ${label}`);
			let end = token.end;
			while (end < source.length && /\s/.test(source.charAt(end))) end++;
			removals.push([token.start, end]);
			continue;
		}
		if (!DECLARATION_KEYS.has(token.value) || !startsStatement(source, token, tokens[index - 1])) continue;
		if (token.value === "function") {
			let cursor = index + 1;
			if (tokens[cursor]?.value === "*") cursor++;
			const name = tokens[cursor];
			if (!name || name.depth !== 0 || !IDENTIFIER.test(name.value)) throw new Error(`missing declaration name after function in ${label}`);
			add(name.value);
			continue;
		}
		if (token.value === "class") {
			const name = tokens[index + 1];
			if (!name || name.depth !== 0 || !IDENTIFIER.test(name.value)) throw new Error(`missing declaration name after class in ${label}`);
			add(name.value);
			continue;
		}
		const declaredBefore = declarations.size;
		let cursor = index + 1;
		let expectName = true;
		while (cursor < tokens.length) {
			const current = tokens[cursor];
			if (!current) break;
			if (expectName && current.depth === 0 && (current.value === "{" || current.value === "[")) {
				const opening = current.value;
				const closing = opening === "{" ? "}" : "]";
				let nested = 0;
				for (cursor++; cursor < tokens.length; cursor++) {
					const part = tokens[cursor];
					if (!part) break;
					if (part.value === opening) nested++;
					else if (part.value === closing) {
						nested--;
						if (nested === 0) break;
					} else if (nested > 0 && IDENTIFIER.test(part.value) && tokens[cursor + 1]?.value !== ":") {
						add(part.value);
					}
				}
				expectName = false;
				cursor++;
				continue;
			}
			if (current.depth !== 0) {
				cursor++;
				continue;
			}
			if (expectName) {
				if (IDENTIFIER.test(current.value)) {
					add(current.value);
					expectName = false;
				} else if (current.value !== "=") {
					break;
				}
			} else if (current.value === ",") {
				expectName = true;
			} else if (current.value === ";" || ((DECLARATION_KEYS.has(current.value) || current.value === "export" || current.value === "import") && startsStatement(source, current, tokens[cursor - 1]))) {
				break;
			}
			cursor++;
		}
		if (declarations.size === declaredBefore) throw new Error(`missing declaration name after ${token.value} in ${label}`);
		index = Math.max(index, cursor - 1);
	}
	let code = source;
	for (const [from, to] of removals.toSorted((a, b) => b[0] - a[0])) {
		code = code.slice(0, from) + code.slice(to);
	}
	return code;
}

function insertMarker(template: string, marker: string, value: string): string {
	const first = template.indexOf(marker);
	if (first < 0) throw new Error(`page template is missing ${marker}`);
	if (template.indexOf(marker, first + marker.length) >= 0) throw new Error(`page template contains duplicate ${marker}`);
	return template.slice(0, first) + value + template.slice(first + marker.length);
}

export function assembleHtmlPage(options: { html: string; styles: readonly string[]; scripts: readonly (string | PageScript)[] }): () => string {
	const css = options.styles.map((path) => readFileSync(path, "utf8")).join("\n");
	const declarations = new Map<string, string>();
	const included = new Set<string>();
	const basenames = new Set<string>();
	const chunks: string[] = [];
	for (const entry of options.scripts) {
		const entryScript = typeof entry === "string" ? { path: entry } : entry;
		const base = entryScript.path.split(/[\\/]/).pop() ?? entryScript.path;
		if (!entryScript.path || included.has(entryScript.path) || basenames.has(base)) {
			throw new Error(`duplicate or invalid page script: ${entryScript.path}`);
		}
		for (const dependency of entryScript.dependsOn ?? []) {
			const dependencyBase = dependency.split(/[\\/]/).pop() ?? dependency;
			if (!included.has(dependency) && !basenames.has(dependencyBase)) {
				throw new Error(`page script ${entryScript.path} depends on ${dependency}, which must appear before it`);
			}
		}
		chunks.push(analyzeScript(readFileSync(entryScript.path, "utf8"), entryScript.path, declarations));
		included.add(entryScript.path);
		basenames.add(base);
	}
	const js = chunks.join("\n;\n");
	const script = `(() => {\n"use strict";\n${js}\n})();`;
	let html = readFileSync(options.html, "utf8");
	html = insertMarker(html, "/* __INLINE_CSS__ */", css);
	html = insertMarker(html, "/* __INLINE_JS__ */", script.replace(/<\/script/gi, "<\\/script"));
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
