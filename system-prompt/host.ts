import type { BuildSystemPromptOptions, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { nativePromptSections } from "../host.ts";
import type { PromptSnapshot, PromptSource } from "./model.ts";

const NAMES: Record<string, string> = {
  preamble: "Identity", tools: "Tools", rules: "Rules", docs: "Pi documentation", addendum: "Additional instructions",
  project_context: "Project context", skills: "Skills", cwd: "Working directory",
  golden_ratio_persona: "Persona", golden_ratio_subagents: "Subagents",
};

export const normalizeNewlines = (value: string): string => value.replace(/\r\n?/g, "\n");
export const singleLine = (value: string): string => value.replace(/[\r\n]/g, "");

/** Canonicalize every host prompt input before native rendering, profile composition, or snapshot capture. */
export function normalizePromptInputs<T extends Omit<BuildSystemPromptOptions, "cwd"> & { cwd?: string }>(options: T): T {
  if (options.cwd !== undefined) options.cwd = singleLine(options.cwd);
  if (options.customPrompt !== undefined) options.customPrompt = normalizeNewlines(options.customPrompt);
  if (options.appendSystemPrompt !== undefined) options.appendSystemPrompt = normalizeNewlines(options.appendSystemPrompt);
  if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt = normalizeNewlines(options.forceSystemPrompt);
  if (options.sections !== undefined) {
    for (const [id, text] of Object.entries(options.sections)) options.sections[id] = normalizeNewlines(text);
  }
  if (options.contextFiles !== undefined) {
    options.contextFiles = options.contextFiles.map((file) => ({ ...file, path: singleLine(file.path), content: normalizeNewlines(file.content) }));
  }
  if (options.skills !== undefined) {
    options.skills = options.skills.map((skill) => ({
      ...skill, name: singleLine(skill.name), description: normalizeNewlines(skill.description), filePath: singleLine(skill.filePath),
    }));
  }
  if (options.toolSnippets !== undefined) {
    options.toolSnippets = Object.fromEntries(Object.entries(options.toolSnippets).map(([name, text]) => [name, normalizeNewlines(text)]));
  }
  if (options.toolGuidelines !== undefined) {
    options.toolGuidelines = Object.fromEntries(Object.entries(options.toolGuidelines).map(([name, guidelines]) => [name, guidelines.map(normalizeNewlines)]));
  }
  if (options.promptGuidelines !== undefined) options.promptGuidelines = options.promptGuidelines.map(normalizeNewlines);
  if (options.selectedTools !== undefined && options.selectedTools.some((name) => singleLine(name) !== name)) {
    options.selectedTools = options.selectedTools.map(singleLine);
  }
  if (options.hiddenTools !== undefined && options.hiddenTools.some((name) => singleLine(name) !== name)) {
    options.hiddenTools = options.hiddenTools.map(singleLine);
  }
  return options;
}

/** Canonicalize every text surface exactly like the browser renderer. */
export function normalizePromptSnapshot(snapshot: PromptSnapshot): PromptSnapshot {
  return {
    ...snapshot,
    defaultPrompt: normalizeNewlines(snapshot.defaultPrompt),
    variables: Object.fromEntries(Object.entries(snapshot.variables).map(([key, value]) => [key, normalizeNewlines(value)])),
    cwd: singleLine(snapshot.cwd),
    model: singleLine(snapshot.model),
    provider: singleLine(snapshot.provider),
    sources: snapshot.sources.map((source) => ({
      ...source, name: singleLine(source.name), text: normalizeNewlines(source.text), paths: source.paths.map(singleLine),
    })),
    files: snapshot.files.map((file) => ({ ...file, path: singleLine(file.path), content: normalizeNewlines(file.content) })),
    skills: snapshot.skills.map((skill) => ({
      ...skill, name: singleLine(skill.name), description: normalizeNewlines(skill.description), filePath: singleLine(skill.filePath),
    })),
    tools: snapshot.tools.map(singleLine),
    ...(snapshot.toolSnippets
      ? { toolSnippets: Object.fromEntries(Object.entries(snapshot.toolSnippets).map(([key, value]) => [key, normalizeNewlines(value)])) }
      : {}),
    ...(snapshot.toolGuidelines
      ? { toolGuidelines: Object.fromEntries(Object.entries(snapshot.toolGuidelines).map(([key, value]) => [key, value.map(normalizeNewlines)])) }
      : {}),
    ...(snapshot.promptGuidelines ? { promptGuidelines: snapshot.promptGuidelines.map(normalizeNewlines) } : {}),
  };
}

export async function capturePrompt(
  options: BuildSystemPromptOptions,
  ctx: Pick<ExtensionContext, "model">,
  rendered?: Record<string, string>,
): Promise<PromptSnapshot> {
  const rawSections = rendered ?? (options.forceSystemPrompt === undefined ? await nativePromptSections(options) : { upstream: options.forceSystemPrompt });
  const sections = Object.fromEntries(Object.entries(rawSections).map(([id, text]) => [id, normalizeNewlines(text)]));
  const files = (options.contextFiles ?? []).map((file) => ({ ...file }));
  const skills = (options.skills ?? []).map(({ name, description, filePath }) => ({ name, description, filePath }));
  const cwd = singleLine(options.cwd).replace(/\\/g, "/");
  const sources: PromptSource[] = Object.entries(sections).map(([id, text]) => ({
    id, text, name: NAMES[id] ?? (id === "upstream" ? "Upstream prompt" : id.replace(/[_-]/g, " ")),
    kind: id === "project_context" ? "context" : Object.hasOwn(options.sections ?? {}, id) ? "extension" : "pi",
    paths: id === "project_context" ? files.map((file) => file.path) : id === "skills" ? skills.map((skill) => skill.filePath) : id === "cwd" ? [cwd] : [],
  }));
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  const snapshot: PromptSnapshot = {
    sources,
    defaultPrompt: getSystemMessageText({ role: "system", content: "", sections, timestamp: 0 }),
    variables: { cwd, model: ctx.model?.id ?? "", provider: ctx.model?.provider ?? "", date, time: now.toTimeString().slice(0, 8) },
    cwd, model: ctx.model?.id ?? "", provider: ctx.model?.provider ?? "", contextWindow: ctx.model?.contextWindow ?? 0,
    tools: (options.selectedTools ?? []).filter((name) => !options.hiddenTools?.includes(name)),
    files, skills, capturedAt: now.toISOString(),
    ...(options.toolSnippets !== undefined ? { toolSnippets: options.toolSnippets } : {}),
    ...(options.toolGuidelines !== undefined ? { toolGuidelines: options.toolGuidelines } : {}),
    ...(options.promptGuidelines !== undefined ? { promptGuidelines: options.promptGuidelines } : {}),
  };
  return normalizePromptSnapshot(snapshot);
}
