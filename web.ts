import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { dirname, posix, resolve } from "node:path";

const BODY_LIMIT = 256 * 1024;
const CLOSE_GRACE_MS = 5000;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ASSET_PREFIX = "/assets/";
const ASSET_ORIGIN = "http://panel.invalid";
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

const sameOrigin = (req: IncomingMessage): boolean =>
  !req.headers.origin || (!!req.headers.host && (req.headers.origin === `http://${req.headers.host}` || req.headers.origin === `https://${req.headers.host}`));

export function json(res: ServerResponse, status: number, body: unknown): void {
  const serialized: unknown = JSON.stringify(body ?? null);
  const text = typeof serialized === "string" ? serialized : "null";
  res.writeHead(status, { ...RESPONSE_HEADERS, "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

export function readBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  if (req.readableEnded) return Promise.reject(new HttpError(400, "request body already consumed"));
  if (req.destroyed) return Promise.reject(new HttpError(400, "request aborted"));
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    function cleanup(): void {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      req.removeListener("close", onClose);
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
      resolveBody(value);
    }
    function onError(error: Error): void {
      fail(error);
    }
    function onAborted(): void {
      fail(new HttpError(400, "request aborted"));
    }
    function onClose(): void {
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
    req.on("close", onClose);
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

type TokenKind = "name" | "string" | "number" | "punct" | "regex" | "template";
type Token = { kind: TokenKind; value: string };
type ParsedSpecifier = { specifier: string; next: number };

const REGEX_AFTER_KEYWORD = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "new", "in", "of", "instanceof", "yield", "await", "else", "do",
]);
const CONTROL_HEAD_KEYWORD = new Set(["if", "while", "for", "with", "switch", "catch"]);
const NUMBER_LITERAL = /^(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?)/;

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isNameStart = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$" || c.charCodeAt(0) >= 0x80;
const isNamePart = (c: string): boolean => isNameStart(c) || isDigit(c);
const isWhitespace = (c: string): boolean => /\s/.test(c);

/** Minimal JS lexer: enough to skip comments, strings, templates and regex literals before reading module declarations. */
class ModuleLexer {
  private index = 0;
  private last: Token | undefined;
  private readonly parens: boolean[] = [];
  private afterControlParen = false;
  private newlineSeen = false;

  constructor(private readonly source: string) {}

  next(): Token | undefined {
    return this.scan();
  }

  private record(token: Token): Token {
    this.last = token;
    return token;
  }

  private scan(): Token | undefined {
    this.skipTrivia();
    const separatedByNewline = this.newlineSeen;
    this.newlineSeen = false;
    if (this.index >= this.source.length) return undefined;
    const c = this.source.charAt(this.index);
    if (c === '"' || c === "'") return this.record({ kind: "string", value: this.readString(c) });
    if (c === "`") {
      this.skipTemplate();
      return this.record({ kind: "template", value: "" });
    }
    if (isNameStart(c)) return this.record({ kind: "name", value: this.readName() });
    if (isDigit(c) || (c === "." && isDigit(this.source.charAt(this.index + 1)))) {
      const match = NUMBER_LITERAL.exec(this.source.slice(this.index));
      const value = match?.[0] ?? c;
      this.index += value.length;
      return this.record({ kind: "number", value });
    }
    if (c === "/" && this.source.charAt(this.index + 1) !== "/" && this.source.charAt(this.index + 1) !== "*" && this.regexAllowed(separatedByNewline)) {
      return this.record({ kind: "regex", value: this.readRegex() });
    }
    if (c === "?" && this.source.charAt(this.index + 1) === ".") {
      this.index += 2;
      return this.record({ kind: "punct", value: "?." });
    }
    this.index++;
    let closedControl = false;
    if (c === "(") {
      const previous = this.last;
      this.parens.push(previous?.kind === "name" && CONTROL_HEAD_KEYWORD.has(previous.value));
    } else if (c === ")") {
      closedControl = this.parens.pop() ?? false;
    }
    this.afterControlParen = closedControl;
    return this.record({ kind: "punct", value: c });
  }

  private regexAllowed(separatedByNewline: boolean): boolean {
    const last = this.last;
    if (!last) return true;
    if (last.kind === "name") return REGEX_AFTER_KEYWORD.has(last.value);
    if (last.kind === "punct") {
      if (last.value === ")") return this.afterControlParen;
      if (last.value === "}") return separatedByNewline;
      return last.value !== "]" && last.value !== "." && last.value !== "?.";
    }
    return false;
  }

  private skipTrivia(): void {
    while (this.index < this.source.length) {
      const c = this.source.charAt(this.index);
      if (isWhitespace(c)) {
        if (c === "\n" || c === "\r") this.newlineSeen = true;
        this.index++;
        continue;
      }
      if (this.index === 0 && c === "#" && this.source.charAt(1) === "!") {
        this.index += 2;
        while (this.index < this.source.length && this.source.charAt(this.index) !== "\n" && this.source.charAt(this.index) !== "\r") this.index++;
        continue;
      }
      if (c === "/" && this.source.charAt(this.index + 1) === "/") {
        this.index += 2;
        while (this.index < this.source.length && this.source.charAt(this.index) !== "\n" && this.source.charAt(this.index) !== "\r") this.index++;
        continue;
      }
      if (c === "/" && this.source.charAt(this.index + 1) === "*") {
        this.index += 2;
        const end = this.source.indexOf("*/", this.index);
        const stop = end === -1 ? this.source.length : end;
        if (/[\n\r]/.test(this.source.slice(this.index, stop))) this.newlineSeen = true;
        this.index = end === -1 ? this.source.length : end + 2;
        continue;
      }
      break;
    }
  }

  private readName(): string {
    const start = this.index;
    while (this.index < this.source.length && isNamePart(this.source.charAt(this.index))) this.index++;
    return this.source.slice(start, this.index);
  }

  private readHex(length: number): number | undefined {
    const text = this.source.slice(this.index, this.index + length);
    if (text.length !== length || !/^[0-9a-fA-F]+$/.test(text)) return undefined;
    this.index += length;
    return Number.parseInt(text, 16);
  }

  private readString(quote: string): string {
    this.index++;
    let value = "";
    while (this.index < this.source.length) {
      const c = this.source.charAt(this.index++);
      if (c === quote) return value;
      if (c !== "\\") {
        value += c;
        continue;
      }
      if (this.index >= this.source.length) break;
      const escape = this.source.charAt(this.index++);
      switch (escape) {
        case "n": value += "\n"; break;
        case "r": value += "\r"; break;
        case "t": value += "\t"; break;
        case "b": value += "\b"; break;
        case "f": value += "\f"; break;
        case "v": value += "\v"; break;
        case "0": value += "\0"; break;
        case "\n": break;
        case "\r": if (this.source.charAt(this.index) === "\n") this.index++; break;
        case "x": {
          const hex = this.readHex(2);
          value += hex === undefined ? "x" : String.fromCharCode(hex);
          break;
        }
        case "u": {
          if (this.source.charAt(this.index) === "{") {
            this.index++;
            const start = this.index;
            while (this.index < this.source.length && this.source.charAt(this.index) !== "}") this.index++;
            const hex = this.source.slice(start, this.index);
            if (this.source.charAt(this.index) === "}") this.index++;
            const code = /^[0-9a-fA-F]+$/.test(hex) ? Number.parseInt(hex, 16) : Number.NaN;
            value += Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : "u";
          } else {
            const hex = this.readHex(4);
            value += hex === undefined ? "u" : String.fromCharCode(hex);
          }
          break;
        }
        default: value += escape;
      }
    }
    return value;
  }

  private readRegex(): string {
    const start = this.index;
    this.index++;
    let inClass = false;
    while (this.index < this.source.length) {
      const c = this.source.charAt(this.index);
      if (c === "\\") {
        this.index += 2;
        continue;
      }
      if (c === "\n" || c === "\r") break;
      this.index++;
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    while (isNamePart(this.source.charAt(this.index))) this.index++;
    return this.source.slice(start, this.index);
  }

  private skipTemplate(): void {
    this.index++;
    while (this.index < this.source.length) {
      const c = this.source.charAt(this.index);
      if (c === "\\") {
        this.index += 2;
        continue;
      }
      if (c === "`") {
        this.index++;
        return;
      }
      if (c === "$" && this.source.charAt(this.index + 1) === "{") {
        this.index += 2;
        this.skipTemplateExpression();
        continue;
      }
      this.index++;
    }
  }

  private skipTemplateExpression(): void {
    const savedLast = this.last;
    const savedParens = [...this.parens];
    const savedAfterControl = this.afterControlParen;
    const savedNewline = this.newlineSeen;
    this.last = undefined;
    this.afterControlParen = false;
    this.newlineSeen = false;
    this.parens.length = 0;
    let depth = 1;
    while (depth > 0) {
      const token = this.scan();
      if (!token) break;
      if (token.kind === "punct") {
        if (token.value === "{") depth++;
        else if (token.value === "}") depth--;
      }
    }
    this.last = savedLast;
    this.parens.length = 0;
    this.parens.push(...savedParens);
    this.afterControlParen = savedAfterControl;
    this.newlineSeen = savedNewline;
  }
}

const isPunct = (token: Token | undefined, value: string): boolean =>
  token?.kind === "punct" && token.value === value;

function skipBraces(tokens: readonly Token[], openIndex: number): number | undefined {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token || token.kind !== "punct") continue;
    if (token.value === "{") depth++;
    else if (token.value === "}") {
      depth--;
      if (depth === 0) return index + 1;
    }
  }
  return undefined;
}

function parseImportSpecifier(tokens: readonly Token[], start: number): ParsedSpecifier | undefined {
  let index = start + 1;
  const first = tokens[index];
  if (!first || isPunct(first, "(") || isPunct(first, ".")) return undefined;
  if (first.kind === "string") return { specifier: first.value, next: index + 1 };
  let requiresClause = false;
  if (first.kind === "name") {
    index++;
    const separator = tokens[index];
    if (isPunct(separator, ",")) {
      index++;
      requiresClause = true;
    } else if (!(separator?.kind === "name" && separator.value === "from")) {
      return undefined;
    }
  } else if (!isPunct(first, "*") && !isPunct(first, "{")) {
    return undefined;
  }
  const clause = tokens[index];
  if (isPunct(clause, "*")) {
    index++;
    const asToken = tokens[index];
    if (!(asToken?.kind === "name" && asToken.value === "as")) return undefined;
    index++;
    const binding = tokens[index];
    if (binding?.kind !== "name") return undefined;
    index++;
  } else if (isPunct(clause, "{")) {
    const after = skipBraces(tokens, index);
    if (after === undefined) return undefined;
    index = after;
  } else if (requiresClause) {
    return undefined;
  }
  const fromToken = tokens[index];
  if (!(fromToken?.kind === "name" && fromToken.value === "from")) return undefined;
  const specifierToken = tokens[index + 1];
  if (specifierToken?.kind !== "string") return undefined;
  return { specifier: specifierToken.value, next: index + 2 };
}

function parseExportSpecifier(tokens: readonly Token[], start: number): ParsedSpecifier | undefined {
  let index = start + 1;
  const next = tokens[index];
  if (isPunct(next, "*")) {
    index++;
    if (tokens[index]?.kind === "name" && tokens[index]?.value === "as") {
      index++;
      const binding = tokens[index];
      if (binding?.kind !== "name") return undefined;
      index++;
    }
    const fromToken = tokens[index];
    if (!(fromToken?.kind === "name" && fromToken.value === "from")) return undefined;
    const specifierToken = tokens[index + 1];
    if (specifierToken?.kind !== "string") return undefined;
    return { specifier: specifierToken.value, next: index + 2 };
  }
  if (isPunct(next, "{")) {
    const after = skipBraces(tokens, index);
    if (after === undefined) return undefined;
    index = after;
    const fromToken = tokens[index];
    if (!(fromToken?.kind === "name" && fromToken.value === "from")) return undefined;
    const specifierToken = tokens[index + 1];
    if (specifierToken?.kind !== "string") return undefined;
    return { specifier: specifierToken.value, next: index + 2 };
  }
  return undefined;
}

function staticImportSpecifiers(source: string): string[] {
  const lexer = new ModuleLexer(source);
  const tokens: Token[] = [];
  for (let token = lexer.next(); token; token = lexer.next()) tokens.push(token);
  const specifiers: string[] = [];
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token) continue;
    if (token.kind === "punct") {
      if (token.value === "{") braces++;
      else if (token.value === "}") { if (braces > 0) braces--; }
      else if (token.value === "(") parens++;
      else if (token.value === ")") { if (parens > 0) parens--; }
      else if (token.value === "[") brackets++;
      else if (token.value === "]") { if (brackets > 0) brackets--; }
      continue;
    }
    if (braces !== 0 || parens !== 0 || brackets !== 0) continue;
    if (token.kind !== "name" || (token.value !== "import" && token.value !== "export")) continue;
    const previous = tokens[index - 1];
    if (isPunct(previous, ".") || isPunct(previous, "?.")) continue;
    const parsed = token.value === "import" ? parseImportSpecifier(tokens, index) : parseExportSpecifier(tokens, index);
    if (!parsed) continue;
    specifiers.push(parsed.specifier);
    index = parsed.next - 1;
  }
  return specifiers;
}

function decodedAssetPath(pathname: string): string {
  if (!pathname.startsWith(ASSET_PREFIX)) throw new Error(`page asset must live under ${ASSET_PREFIX}: ${pathname}`);
  const relative = pathname.slice(ASSET_PREFIX.length);
  if (!relative) throw new Error(`page asset path is empty: ${pathname}`);
  return relative.split("/").map((segment) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`invalid page asset URL encoding: ${pathname}`);
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      throw new Error(`page asset URL escapes ${ASSET_PREFIX}: ${pathname}`);
    }
    return decoded;
  }).join("/");
}

function resolveModuleTarget(
  entry: { url: string; file: string },
  current: { url: string; file: string },
  specifier: string,
): { url: string; file: string } {
  if (!specifier.startsWith("./") && !specifier.startsWith("../") && !specifier.startsWith("/")) {
    throw new Error(`page module import must be relative or root-relative: ${specifier} (from ${current.url})`);
  }
  let resolved: URL;
  try {
    resolved = new URL(specifier, new URL(current.url, ASSET_ORIGIN));
  } catch {
    throw new Error(`invalid page module import: ${specifier} (from ${current.url})`);
  }
  if (resolved.origin !== ASSET_ORIGIN) throw new Error(`page module import must stay on this panel: ${specifier} (from ${current.url})`);
  if (!resolved.pathname.startsWith(ASSET_PREFIX)) {
    throw new Error(`page module import must resolve under ${ASSET_PREFIX}: ${specifier} (from ${current.url})`);
  }
  const entryPath = decodedAssetPath(new URL(entry.url, ASSET_ORIGIN).pathname);
  const targetPath = decodedAssetPath(resolved.pathname);
  const relativeFile = posix.relative(posix.dirname(entryPath), targetPath);
  return { url: resolved.pathname, file: resolve(dirname(entry.file), relativeFile) };
}

/** Resolve one client module's static import closure; every referenced file must exist so a missing module fails panel startup instead of 404ing in the browser. */
export function staticModuleAssets(entry: { url: string; file: string }): PageAssetInput[] {
  const entryUrl = new URL(entry.url, ASSET_ORIGIN);
  if (entryUrl.origin !== ASSET_ORIGIN || !entryUrl.pathname.startsWith(ASSET_PREFIX)) {
    throw new Error(`page asset must live under ${ASSET_PREFIX}: ${entry.url}`);
  }
  decodedAssetPath(entryUrl.pathname);
  const normalizedEntry = { url: entryUrl.pathname, file: entry.file };
  const files = new Map<string, string>();
  const pending = [normalizedEntry];
  for (let index = 0; index < pending.length; index++) {
    const current = pending[index];
    if (!current || files.has(current.url)) continue;
    files.set(current.url, current.file);
    for (const specifier of staticImportSpecifiers(readFileSync(current.file, "utf8"))) {
      const target = resolveModuleTarget(normalizedEntry, current, specifier);
      if (!files.has(target.url)) pending.push(target);
    }
  }
  return [...files].map(([url, file]) => ({ url, file }));
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
  const template = readFileSync(options.html, "utf8");
  const replace = options.replace ?? {};
  const replacements = Object.entries(replace);
  const supplied = new Set<string>();
  for (const marker of Object.keys(replace)) {
    if (!marker) throw new Error("page template marker must not be empty");
    if (!template.includes(marker)) throw new Error(`page template is missing ${marker}`);
    supplied.add(marker);
  }
  const unresolved = new Set<string>();
  for (const match of template.matchAll(/__[A-Za-z0-9][A-Za-z0-9_]*__/g)) {
    if (!supplied.has(match[0])) unresolved.add(match[0]);
  }
  if (unresolved.size > 0) throw new Error(`page template has unresolved placeholders: ${[...unresolved].join(", ")}`);
  let html = template;
  if (replacements.length > 0) {
    const values = new Map(replacements);
    const pattern = new RegExp(
      replacements.map(([marker]) => marker).sort((a, b) => b.length - a.length).map(escapeRegExp).join("|"),
      "g",
    );
    html = template.replace(pattern, (match) => values.get(match) ?? match);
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
        if ((req.method !== "GET" && req.method !== "HEAD") || !asset) return deny(req, res, 404, "not found");
        touch();
        res.writeHead(200, { ...RESPONSE_HEADERS, "content-type": asset.type });
        res.end(asset.body);
        return;
      }
      if (!((req.method === "GET" || req.method === "HEAD") && (options.publicPaths ?? []).includes(url.pathname))) {
        const bearerValid = tokenMatches(token, /^bearer (.*)$/i.exec(req.headers.authorization ?? "")?.[1]);
        if (!bearerValid) return deny(req, res, 403, "forbidden");
      }
      touch();
      await handle(req, res, url);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      let status = 500;
      let message = "internal server error";
      if (error instanceof HttpError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) {
        status = error.status;
        message = error.message;
      }
      json(res, status, { error: message });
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

type InFlight = {
  startHandler: () => void;
  finishHandler: () => void;
  responseDone: () => void;
};

/** Serve one authenticated loopback page with a method/path route table. */
export async function listenPanel(options: LoopbackPanelOptions) {
  const token = randomUUID();
  let closed = false;
  const active = new Set<InFlight>();
  const records = new WeakMap<IncomingMessage, InFlight>();
  let tornDown = false;
  let forced = false;
  let serverClosed = false;
  let closePromise: Promise<void> | undefined;
  let closeResolve: (() => void) | undefined;
  let closeReject: ((error: unknown) => void) | undefined;
  let teardownError: unknown;
  let teardownFailed = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  function maybeComplete(): void {
    if (!closed || !tornDown || !serverClosed) return;
    if (!forced && active.size > 0) return;
    const resolveClose = closeResolve;
    const rejectClose = closeReject;
    closeResolve = undefined;
    closeReject = undefined;
    if (teardownFailed) rejectClose?.(teardownError);
    else resolveClose?.();
  }

  function teardown(): void {
    if (tornDown) return;
    tornDown = true;
    try {
      options.onClose?.();
    } catch (error) {
      teardownFailed = true;
      teardownError = error;
    } finally {
      maybeComplete();
    }
  }

  function trackRequest(req: IncomingMessage, res: ServerResponse): void {
    let handlerStarted = false;
    let handlerFinished = false;
    let responseFinished = false;
    let settled = false;
    const record: InFlight = {
      startHandler: () => { handlerStarted = true; },
      finishHandler: () => {
        handlerFinished = true;
        settleIfDone();
      },
      responseDone: () => {
        responseFinished = true;
        settleIfDone();
      },
    };
    function settleIfDone(): void {
      if (settled || !responseFinished || (handlerStarted && !handlerFinished)) return;
      settled = true;
      active.delete(record);
      if (active.size === 0) onActiveDone();
    }
    active.add(record);
    records.set(req, record);
    res.once("finish", record.responseDone);
    res.once("close", record.responseDone);
  }

  function onActiveDone(): void {
    if (!closed || active.size > 0) return;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    server.closeIdleConnections();
    teardown();
    server.closeIdleConnections();
  }

  function resolveRoute(method: string, pathname: string): PanelRoute | undefined {
    const ownRoute = (key: string): PanelRoute | undefined =>
      Object.hasOwn(options.routes, key) ? options.routes[key] : undefined;
    return ownRoute(`${method} ${pathname}`) ?? (method === "HEAD" ? ownRoute(`GET ${pathname}`) : undefined);
  }

  const listener = withLoopbackAuth(token, options.touch ?? (() => {}), async (req, res, url) => {
    const record = records.get(req);
    record?.startHandler();
    try {
      const route = resolveRoute(req.method ?? "", url.pathname);
      if (!route) {
        json(res, 404, { error: "not found" });
        return;
      }
      await route(req, res, url);
    } finally {
      record?.finishHandler();
    }
  }, { publicPaths: options.publicPaths, assets: options.page.assets });

  const server = createServer((req, res) => {
    trackRequest(req, res);
    listener(req, res);
  });

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = new Promise<void>((resolvePromise, rejectPromise) => {
      closeResolve = resolvePromise;
      closeReject = rejectPromise;
    });
    server.close((error?: Error) => {
      if (error) {
        const rejectClose = closeReject;
        closeResolve = undefined;
        closeReject = undefined;
        rejectClose?.(error);
        return;
      }
      serverClosed = true;
      maybeComplete();
    });
    server.closeIdleConnections();
    if (active.size === 0) {
      teardown();
    } else {
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        forced = true;
        server.closeAllConnections();
        server.closeIdleConnections();
        teardown();
        maybeComplete();
      }, CLOSE_GRACE_MS);
    }
    return closePromise;
  }

  return {
    url: `http://127.0.0.1:${await listenLoopback(server)}/#token=${encodeURIComponent(token)}`,
    close,
    closed: () => closed,
  };
}

export function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("panel did not bind a TCP port"));
      server.unref();
      resolvePromise(address.port);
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
