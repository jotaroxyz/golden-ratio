import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, type BuildSystemPromptOptions, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { PromptSnapshot, PromptSource } from "./model.ts";

type Builder = { buildSystemPromptSections(options: BuildSystemPromptOptions): Record<string, string> };
let builder: Promise<Builder> | undefined;

async function nativeSections(options: BuildSystemPromptOptions): Promise<Record<string, string>> {
  // pi does not export its section renderer through the extension API.
  builder ??= import(pathToFileURL(join(getPackageDir(), "dist/core/system-prompt.js")).href).then((module: unknown) => {
    if (module === null || typeof module !== "object" || !("buildSystemPromptSections" in module) || typeof module.buildSystemPromptSections !== "function") {
      throw new Error("this Pi version does not expose its native prompt section renderer");
    }
    return module as Builder;
  });
  return (await builder).buildSystemPromptSections(options);
}

const NAMES: Record<string, string> = {
  preamble: "Identity", tools: "Tools", rules: "Rules", docs: "Pi documentation", addendum: "Additional instructions",
  project_context: "Project context", skills: "Skills", cwd: "Working directory",
  golden_ratio_persona: "Persona", golden_ratio_subagents: "Subagents",
};

export async function capturePrompt(
  options: BuildSystemPromptOptions,
  ctx: Pick<ExtensionContext, "model">,
  rendered?: Record<string, string>,
): Promise<PromptSnapshot> {
  const sections = rendered ?? (options.forceSystemPrompt === undefined ? await nativeSections(options) : { upstream: options.forceSystemPrompt });
  const files = (options.contextFiles ?? []).map((file) => ({ ...file }));
  const skills = (options.skills ?? []).map(({ name, description, filePath }) => ({ name, description, filePath }));
  const sources: PromptSource[] = Object.entries(sections).map(([id, text]) => ({
    id, text, name: NAMES[id] ?? (id === "upstream" ? "Upstream prompt" : id.replace(/[_-]/g, " ")),
    kind: id === "project_context" ? "context" : Object.hasOwn(options.sections ?? {}, id) ? "extension" : "pi",
    paths: id === "project_context" ? files.map((file) => file.path) : id === "skills" ? skills.map((skill) => skill.filePath) : id === "cwd" ? [options.cwd] : [],
  }));
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  const cwd = options.cwd.replace(/\\/g, "/");
  const model = ctx.model?.id ?? "";
  const provider = ctx.model?.provider ?? "";
  return {
    sources, defaultPrompt: getSystemMessageText({ role: "system", content: "", sections, timestamp: 0 }),
    variables: { cwd, model, provider, date, time: now.toTimeString().slice(0, 8) },
    cwd, model, provider, contextWindow: ctx.model?.contextWindow ?? 0,
    tools: (options.selectedTools ?? []).filter((name) => !options.hiddenTools?.includes(name)),
    files, skills, capturedAt: now.toISOString(),
  };
}
