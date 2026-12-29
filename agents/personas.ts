import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVEL_OPTIONS, isThinkingLevel } from "./model.ts";
import { isRecord } from "../util.ts";
import { reservedBashCommand } from "./capabilities.ts";

export function resolveAgentsDirectory(value?: string): string {
  if (!value) return join(getAgentDir(), "agents");
  if (value === "~") return homedir();
  if (/^~[\\/]/.test(value)) return resolve(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(getAgentDir(), value);
}

export interface Capabilities {
  tools: string[] | null;
  bash: string[] | null;
}

export interface Persona extends Capabilities {
  name: string;
  description: string;
  mode: "agent" | "subagent" | "all";
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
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

const RESERVED_PERSONA_NAMES = new Set(["none"]);

function validatePersonaName(name: string): void {
  if (!name.trim()) throw new Error("persona name must not be empty");
  if (name !== name.trim()) throw new Error("persona name must not have leading or trailing whitespace");
  if (RESERVED_PERSONA_NAMES.has(name)) throw new Error(`persona name is reserved: ${name}`);
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) throw new Error("persona name must not contain control characters");
  }
}

export function parsePersona(name: string, source: string): Persona {
  validatePersonaName(name);
  const { frontmatter, body } = parseStrictFrontmatter(source);
  if (!isRecord(frontmatter)) throw new Error("frontmatter must be a mapping");
  const extra = Object.keys(frontmatter).filter((key) => !["description", "mode", "tools", "model", "thinking"].includes(key));
  if (extra.length) throw new Error(`unknown fields: ${extra.join(", ")}`);
  const mode = frontmatter.mode == null || frontmatter.mode === "" ? "agent" : frontmatter.mode;
  if (mode !== "agent" && mode !== "subagent" && mode !== "all") {
    throw new Error("mode must be agent, subagent, or all");
  }
  const description = frontmatter.description ?? "";
  if (typeof description !== "string") {
    throw new Error("description must be a string");
  }
  const modelValue = frontmatter.model;
  if (modelValue != null && typeof modelValue !== "string") {
    throw new Error("model must be a string");
  }
  const model = typeof modelValue === "string" && modelValue.trim() ? modelValue.trim() : undefined;
  const thinkingValue = frontmatter.thinking;
  if (thinkingValue != null && typeof thinkingValue !== "string") {
    throw new Error("thinking must be a string");
  }
  const thinkingText = typeof thinkingValue === "string" ? thinkingValue.trim() : "";
  if (thinkingText && !isThinkingLevel(thinkingText)) {
    throw new Error(`thinking must be one of ${THINKING_LEVEL_OPTIONS.join(", ")}`);
  }
  const thinking = thinkingText ? thinkingText as ThinkingLevel : undefined;
  return {
    name,
    description,
    mode,
    prompt: body.trim(),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...parseCapabilities(frontmatter.tools),
  };
}

type CachedPersonaFile = { signature: string; persona?: Persona; error?: string };
const personaDirectoryCache = new Map<string, Map<string, CachedPersonaFile>>();

export async function loadPersonas(directory: string): Promise<{ personas: Persona[]; errors: string[] }> {
  const entries = (await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  })).filter((file) => /\.md$/i.test(file.name) && (file.isFile() || file.isSymbolicLink()))
    .sort((a, b) => a.name.localeCompare(b.name));
  const previous = personaDirectoryCache.get(directory);
  const cache = new Map<string, CachedPersonaFile>();
  personaDirectoryCache.set(directory, cache);
  const loaded: { file: string; cached?: CachedPersonaFile; persona?: Persona; error?: string }[] = await Promise.all(entries.map(async (file) => {
    const path = join(directory, file.name);
    let signature: string | undefined;
    try {
      const info = await stat(path, { bigint: true });
      signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch {}
    const cached = signature === undefined ? undefined : previous?.get(file.name);
    if (cached && cached.signature === signature) {
      cache.set(file.name, cached);
      return { file: file.name, cached };
    }
    try {
      const source = await readFile(path, "utf8");
      const persona = parsePersona(basename(file.name, file.name.slice(-3)), source);
      if (signature !== undefined) cache.set(file.name, { signature, persona });
      return { file: file.name, persona };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (signature !== undefined) cache.set(file.name, { signature, error: message });
      return { file: file.name, error: message };
    }
  }));
  const personas: Persona[] = [];
  const errors: string[] = [];
  const names = new Set<string>();
  for (const result of loaded) {
    if (result.cached) {
      if (result.cached.persona) {
        if (names.has(result.cached.persona.name)) errors.push(`${result.file}: duplicate persona name: ${result.cached.persona.name}`);
        else {
          names.add(result.cached.persona.name);
          personas.push(result.cached.persona);
        }
      } else if (result.cached.error !== undefined) errors.push(`${result.file}: ${result.cached.error}`);
      continue;
    }
    if (result.persona) {
      if (names.has(result.persona.name)) errors.push(`${result.file}: duplicate persona name: ${result.persona.name}`);
      else {
        names.add(result.persona.name);
        personas.push(result.persona);
      }
    } else if (result.error !== undefined) errors.push(`${result.file}: ${result.error}`);
  }
  personas.sort((a, b) => a.name.localeCompare(b.name));
  return { personas, errors: errors.sort() };
}

export const mainPersonas = (personas: Persona[]) => personas.filter((persona) => persona.mode !== "subagent");
export const childPersonas = (personas: Persona[]) => personas.filter((persona) => persona.mode !== "agent");

export function capabilityPrompt(capabilities: Capabilities, effectiveTools?: readonly string[] | null): string {
  let allowed = capabilities.tools;
  if (allowed !== null && effectiveTools !== undefined) {
    const effective = new Set(effectiveTools);
    allowed = allowed.filter((name) => effective.has(name));
  }
  const tools = allowed === null ? ""
    : allowed.length ? `allowed tools: ${allowed.join(", ")}.`
    : "no tools are allowed.";
  const bash = capabilities.bash && (allowed === null || allowed.includes("bash"))
    ? `bash accepts only these vetted commands: ${capabilities.bash.join(", ")}. quoting, pipelines, &&, ||, semicolons, and newlines are supported; globs, tilde and variable expansion, redirects, subshells, braces, background jobs, shell keywords, unvetted commands, and execution-capable options are rejected.`
    : "";
  return [tools, bash].filter(Boolean).join("\n");
}
