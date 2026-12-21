import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../util.ts";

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
  if (value == null || (typeof value === "string" && !value.trim())) {
    return { tools: null, bash: null };
  }
  if (typeof value !== "string") throw new Error("tools must be a string");
  const trimmed = value.trim();
  if (trimmed === "all") return { tools: null, bash: null };
  const tools: string[] = [];
  const seen = new Set<string>();
  let bash: string[] | null = null;
  const entry = /([a-zA-Z_][\w:.-]*)(?:\(([^()]*)\))?/y;
  const separator = /[\s,]+/y;
  let offset = 0;
  while (offset < value.length) {
    separator.lastIndex = offset;
    if (separator.exec(value)) offset = separator.lastIndex;
    if (offset === value.length) break;
    entry.lastIndex = offset;
    const [, name, commands] = entry.exec(value) ?? [];
    if (!name || (entry.lastIndex < value.length && !/[\s,]/.test(value.charAt(entry.lastIndex)))) {
      throw new Error(`invalid tools near ${JSON.stringify(value.slice(offset))}`);
    }
    if (seen.has(name)) throw new Error(`duplicate tool: ${name}`);
    seen.add(name);
    if (commands !== undefined) {
      if (name !== "bash") throw new Error("only bash accepts a command list");
      bash = commands.split(/[\s,]+/).filter(Boolean);
      if (!bash.length) {
        // `bash()` advertises the tool while rejecting every command; that is a disabled tool, not an empty allowlist.
        bash = null;
        offset = entry.lastIndex;
        continue;
      }
      if (bash.some((command) => !/^[a-zA-Z0-9_.+-]+$/.test(command))) {
        throw new Error("bash commands must be literal command names");
      }
    }
    tools.push(name);
    offset = entry.lastIndex;
  }
  return { tools, bash };
}

export function parsePersona(name: string, source: string): Persona {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^---(?:\n|$)/.test(text) && !/^---\n[\s\S]*?\n---(?:\n|$)/.test(text)) {
    throw new Error("unclosed frontmatter");
  }
  const { frontmatter, body } = parseFrontmatter(text);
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

export async function loadPersonas(directory: string): Promise<{ personas: Persona[]; errors: string[] }> {
  let files;
  try {
    files = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { personas: [], errors: [] };
    throw error;
  }
  const personas: Persona[] = [];
  const errors: string[] = [];
  await Promise.all(files.filter((file) => /\.md$/i.test(file.name) && (file.isFile() || file.isSymbolicLink())).map(async (file) => {
    try {
      personas.push(parsePersona(basename(file.name, file.name.slice(-3)), await readFile(join(directory, file.name), "utf8")));
    } catch (error) {
      errors.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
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
    ? `bash accepts only these literal commands: ${capabilities.bash.join(", ")}. command names cannot contain glob or tilde characters. quoting, pipelines, &&, ||, semicolons, and newlines are supported; $ and backtick expansion, redirects, subshells, braces, and background jobs are rejected.`
    : "";
  return [tools, bash].filter(Boolean).join("\n");
}
