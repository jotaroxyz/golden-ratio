import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../util.ts";
import { reservedBashCommand } from "./capabilities.ts";

export interface Capabilities {
  tools: string[] | null;
  bash: string[] | null;
}

export interface Persona extends Capabilities {
  name: string;
  description: string;
  mode: "agent" | "subagent" | "all";
  prompt: string;
}

export function parseCapabilities(value: unknown): Capabilities {
  if (value == null || (typeof value === "string" && (!value.trim() || value.trim() === "all"))) return { tools: null, bash: null };
  if (typeof value !== "string") throw new Error("tools must be a string");
  const tools: string[] = [];
  const seen = new Set<string>();
  const entry = /([a-zA-Z_][\w:.-]*)(?:\(([^()]*)\))?/y;
  let bash: string[] | null = null;
  let offset = 0;
  let parsed = false;
  while (true) {
    while (offset < value.length && /[\s,]/.test(value.charAt(offset))) offset++;
    if (offset >= value.length) break;
    entry.lastIndex = offset;
    const match = entry.exec(value);
    if (!match || (entry.lastIndex < value.length && !/[\s,]/.test(value.charAt(entry.lastIndex)))) {
      throw new Error(`invalid tools near ${JSON.stringify(value.slice(offset).trimStart())}`);
    }
    parsed = true;
    offset = entry.lastIndex;
    const name = match[1] ?? "";
    if (seen.has(name)) throw new Error(`duplicate tool: ${name}`);
    seen.add(name);
    if (match[2] !== undefined) {
      if (name !== "bash") throw new Error("only bash accepts a command list");
      const allowed = match[2].split(/[\s,]+/).filter(Boolean);
      for (const command of allowed) {
        if (!/^[a-zA-Z0-9_.+-]+$/.test(command)) throw new Error("bash commands must be literal command names");
        const reserved = reservedBashCommand(command);
        if (reserved) throw new Error(reserved);
      }
      // `bash()` advertises the tool while rejecting every command; that is a disabled tool, not an empty allowlist.
      bash = allowed.length ? allowed : null;
      if (!allowed.length) continue;
    }
    tools.push(name);
  }
  if (!parsed) throw new Error("tools must list at least one tool");
  return { tools, bash };
}

function parseStrictFrontmatter(source: string): { frontmatter: unknown; body: string } {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^\s+---/.test(text)) throw new Error("frontmatter must start at the beginning of the file");
  if (!text.startsWith("---")) return { frontmatter: {}, body: text };
  if (text === "---") throw new Error("unclosed frontmatter");
  if (!text.startsWith("---\n")) throw new Error("frontmatter opening must be an exact --- line");
  const yamlStart = 4;
  let closingStart = -1;
  let closingEnd = -1;
  let sawFencePrefix = false;
  let lineStart = yamlStart;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);
    if (line === "---") {
      closingStart = lineStart;
      closingEnd = lineEnd;
      break;
    }
    if (line.startsWith("---")) sawFencePrefix = true;
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (closingStart === -1) throw new Error("unclosed frontmatter");
  if (sawFencePrefix) throw new Error("invalid frontmatter closing fence");
  const yaml = closingStart === yamlStart ? "" : text.slice(yamlStart, closingStart - 1);
  const body = closingEnd < text.length ? text.slice(closingEnd + 1) : "";
  const { frontmatter } = parseFrontmatter(`---\n${yaml}\n---\n`);
  return { frontmatter, body };
}

export function parsePersona(name: string, source: string): Persona {
  const { frontmatter, body } = parseStrictFrontmatter(source);
  if (!isRecord(frontmatter)) throw new Error("frontmatter must be a mapping");
  const extra = Object.keys(frontmatter).filter((key) => !["description", "mode", "tools"].includes(key));
  if (extra.length) throw new Error(`unknown fields: ${extra.join(", ")}`);
  const mode = frontmatter.mode == null || frontmatter.mode === "" ? "agent" : frontmatter.mode;
  if (mode !== "agent" && mode !== "subagent" && mode !== "all") {
    throw new Error("mode must be agent, subagent, or all");
  }
  const description = frontmatter.description ?? "";
  if (typeof description !== "string") {
    throw new Error("description must be a string");
  }
  return {
    name,
    description,
    mode,
    prompt: body.trim(),
    ...parseCapabilities(frontmatter.tools),
  };
}

type CachedPersonaFile = { signature: string; persona?: Persona; error?: string };
const personaDirectoryCache = new Map<string, Map<string, CachedPersonaFile>>();

export async function loadPersonas(directory: string): Promise<{ personas: Persona[]; errors: string[] }> {
  const personas: Persona[] = [];
  const errors: string[] = [];
  const files = (await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  })).filter((file) => /\.md$/i.test(file.name) && (file.isFile() || file.isSymbolicLink()));
  const previous = personaDirectoryCache.get(directory);
  const cache = new Map<string, CachedPersonaFile>();
  personaDirectoryCache.set(directory, cache);
  await Promise.all(files.map(async (file) => {
    const path = join(directory, file.name);
    let signature: string | undefined;
    try {
      const info = await stat(path, { bigint: true });
      signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch {}
    const cached = signature === undefined ? undefined : previous?.get(file.name);
    if (cached && cached.signature === signature) {
      cache.set(file.name, cached);
      if (cached.persona) personas.push(cached.persona);
      else if (cached.error !== undefined) errors.push(`${file.name}: ${cached.error}`);
      return;
    }
    try {
      const source = await readFile(path, "utf8");
      const persona = parsePersona(basename(file.name, file.name.slice(-3)), source);
      personas.push(persona);
      if (signature !== undefined) cache.set(file.name, { signature, persona });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${file.name}: ${message}`);
      if (signature !== undefined) cache.set(file.name, { signature, error: message });
    }
  }));
  personas.sort((a, b) => a.name.localeCompare(b.name));
  return { personas, errors: errors.sort() };
}

export const mainPersonas = (personas: Persona[]) => personas.filter((persona) => persona.mode !== "subagent");
export const childPersonas = (personas: Persona[]) => personas.filter((persona) => persona.mode !== "agent");

export function capabilityPrompt(capabilities: Capabilities): string {
  const tools = capabilities.tools?.length ? `allowed tools: ${capabilities.tools.join(", ")}.` : "";
  const bash = capabilities.bash
    ? `bash accepts only these literal commands: ${capabilities.bash.join(", ")}. command names cannot contain glob or tilde characters. quoting, pipelines, &&, ||, semicolons, and newlines are supported; $ and backtick expansion, redirects, subshells, braces, background jobs, shell keywords, command-launching builtins, and control constructs are rejected.`
    : "";
  return [tools, bash].filter(Boolean).join("\n");
}
