import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  getAgentDir, truncateHead,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { defineConfigSection, readSection, updateSection, type ConfigSection } from "../config.ts";
import type { Subsystem } from "../subsystems.ts";
import { usePromptPipeline, type PersonaPromptInput, type PromptPipeline } from "../prompt.ts";
import { contributeSettings } from "../settings.ts";
import { isRecord } from "../util.ts";
import { PERSONA_STATE, isPersonaState, lastCustomEntryData, type PersonaState } from "../session.ts";
import { childPersonas, mainPersonas, parsePersona, type Persona } from "./personas.ts";
import { autoResumeEnabled } from "../qol/auto-resume.ts";
import { blockedToolReason } from "./policy.ts";
import { Subagents, type ChildResult } from "./subagents.ts";
import { pickPersona } from "./picker.ts";
import { showSubagents } from "./window.ts";

const TaskSchema = Type.Object({
  id: Type.String({ description: "new or existing subagent id" }),
  persona: Type.Optional(Type.String({ description: "required for new ids" })),
  task: Type.Optional(Type.String({ description: "task or follow-up; omit to wake an existing id" })),
});
const Parameters = Type.Object({ tasks: Type.Array(TaskSchema, { minItems: 1 }) });

export interface AgentsConfig {
  directory?: string;
  persona?: string;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value !== undefined && typeof value !== "string") throw new Error(`agents.${field} must be a string`);
  return value;
}

export const agentsConfigSchema: ConfigSection<AgentsConfig> = {
  parse(value) {
    const stored = value ?? {};
    if (!isRecord(stored)) throw new Error("agents config must be an object");
    return { directory: optionalString(stored.directory, "directory"), persona: optionalString(stored.persona, "persona") };
  },
  serialize: (value) => ({ directory: value.directory, persona: value.persona }),
};
defineConfigSection("agents", agentsConfigSchema);

interface CachedPersonaFile {
  stamp: string;
  persona?: Persona;
  error?: string;
}

interface PersonaCatalog {
  directory: string;
  files: Map<string, CachedPersonaFile>;
  personas: Persona[];
  errors: string[];
}

let catalog: PersonaCatalog | undefined;

async function loadPersonasCached(directory: string): Promise<{ personas: Persona[]; errors: string[] }> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const files = new Map<string, CachedPersonaFile>();
  const previous = catalog?.directory === directory ? catalog.files : undefined;
  let changed = !catalog || catalog.directory !== directory || (previous?.size ?? 0) !== entries.filter((file) => /\.md$/i.test(file.name) && (file.isFile() || file.isSymbolicLink())).length;
  await Promise.all(entries.filter((file) => /\.md$/i.test(file.name) && (file.isFile() || file.isSymbolicLink())).map(async (file) => {
    const path = join(directory, file.name);
    let stamp: string;
    try {
      const info = await stat(path);
      stamp = `${info.mtimeMs}:${info.size}:${info.ino}`;
    } catch (error) {
      stamp = `error:${error instanceof Error ? error.message : String(error)}`;
    }
    const cached = previous?.get(file.name);
    if (cached && cached.stamp === stamp) {
      files.set(file.name, cached);
      return;
    }
    changed = true;
    try {
      const source = await readFile(path, "utf8");
      files.set(file.name, { stamp, persona: parsePersona(basename(file.name, file.name.slice(-3)), source) });
    } catch (error) {
      files.set(file.name, { stamp, error: `${file.name}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }));
  if (!changed && catalog) return { personas: catalog.personas, errors: catalog.errors };
  const personas: Persona[] = [];
  const errors: string[] = [];
  for (const file of files.values()) {
    if (file.persona) personas.push(file.persona);
    if (file.error) errors.push(file.error);
  }
  personas.sort((a, b) => a.name.localeCompare(b.name));
  errors.sort();
  catalog = { directory, files, personas, errors };
  return { personas, errors };
}

export default function agents(pi: ExtensionAPI): void {
  installAgents(pi, usePromptPipeline(pi));
}

export function installAgents(pi: ExtensionAPI, pipeline: PromptPipeline): void {
  let context: ExtensionContext;
  let unavailableNotified = "";
  let personas: Persona[] = [];
  let availableSource: Persona[] | undefined;
  let availablePersonas: Persona[] = [];
  let state: PersonaState = {};
  let config: AgentsConfig = {};
  const subagents = new Subagents(pi, () => context, autoResumeEnabled);

  function directory() {
    const value = config.directory;
    if (!value) return join(getAgentDir(), "agents");
    if (value === "~") return homedir();
    if (/^~[\\/]/.test(value)) return resolve(homedir(), value.slice(2));
    return isAbsolute(value) ? value : resolve(getAgentDir(), value);
  }

  const findMain = (name?: string) => (name ? personas.find((candidate) => candidate.name === name && candidate.mode !== "subagent") : undefined);

  function applyState(next: PersonaState, ctx: ExtensionContext, persist = false): void {
    const name = next.name;
    const persona = name ? findMain(name) : undefined;
    const tools = persona?.tools ?? undefined;
    const unavailable = !!name && !persona;
    const previousTools = next.previousTools ?? (unavailable || tools !== undefined ? pi.getActiveTools() : undefined);
    const nextTools = unavailable ? [] : tools ?? previousTools;
    // A persona without a tool list is a filter that does not narrow anything, so the host set is authoritative.
    if (nextTools !== undefined) pipeline.setActiveTools(nextTools);
    state = !name ? {} : unavailable || tools !== undefined ? { name, previousTools } : { name };
    if (unavailable && unavailableNotified !== name) ctx.ui.notify(`main persona is unavailable: ${name}`, "error");
    unavailableNotified = unavailable ? name : "";
    ctx.ui.setStatus(PERSONA_STATE, name);
    if (persist) pi.appendEntry(PERSONA_STATE, state);
  }

  function applyName(name: string | undefined, ctx: ExtensionContext): void {
    if (name && !findMain(name)) throw new Error(`unknown main persona: ${name}`);
    // Only a persona that declares tools needs a restore baseline; clearing it restores that baseline.
    applyState({ ...(name ? { name } : {}), ...(state.previousTools !== undefined ? { previousTools: state.previousTools } : {}) }, ctx, true);
  }

  async function discover(ctx: ExtensionContext): Promise<void> {
    const loaded = await loadPersonasCached(directory());
    personas = loaded.personas;
    if (availableSource !== personas) {
      availableSource = personas;
      availablePersonas = childPersonas(personas);
    }
    applyState(state, ctx);
    loaded.errors.forEach((error) => ctx.ui.notify(error, "error"));
  }

  function currentPersona(): Persona | undefined {
    const persona = state.name ? findMain(state.name) : undefined;
    if (state.name && !persona) throw new Error(`main persona is unavailable: ${state.name}`);
    return persona;
  }

  async function choose(ctx: ExtensionCommandContext): Promise<void> {
    await discover(ctx);
    if (!ctx.hasUI) return;
    const choice = await pickPersona(ctx, mainPersonas(personas), state.name);
    if (choice !== undefined) applyName(choice || undefined, ctx);
  }

  function restoreStored(ctx: ExtensionContext): void {
    const stored = lastCustomEntryData(ctx.sessionManager.getBranch(), PERSONA_STATE);
    applyState((isPersonaState(stored) ? stored : undefined) ?? { name: config.persona }, ctx);
    subagents.restore();
  }

  pi.registerCommand("persona", {
    description: "select a main-agent persona",
    getArgumentCompletions: (prefix) => {
      const choices = ["none", ...mainPersonas(personas).map((persona) => persona.name)].filter((name) => name.startsWith(prefix));
      return choices.map((name) => ({ value: name, label: name, description: personas.find((persona) => persona.name === name)?.description }));
    },
    async handler(args, ctx) {
      try {
        if (args.trim()) {
          await discover(ctx);
          applyName(args.trim() === "none" ? undefined : args.trim(), ctx);
        } else await choose(ctx);
      } catch (error) { ctx.ui.notify(String(error), "error"); }
    },
  });

  pi.registerCommand("subagents", {
    description: "view, resume, or interrupt subagents",
    handler: (_args, ctx) => showSubagents(subagents, ctx, pi.getSettings().hideThinkingBlock ?? true),
  });

  contributeSettings(pi, [
    { id: "agents.persona", label: "persona", open: choose },
    {
      id: "agents.default", label: "default persona",
      async open(ctx) {
        await discover(ctx);
        const choice = await pickPersona(ctx, mainPersonas(personas), config.persona, "default persona");
        if (choice !== undefined) config = await updateSection("agents", { persona: choice || undefined });
      },
    },
    {
      id: "agents.directory", label: "agent-files directory",
      async open(ctx) {
        const value = await ctx.ui.input("agent-files directory", directory());
        if (value === undefined) return;
        config = await updateSection("agents", { directory: value.trim() || undefined });
        await discover(ctx);
      },
    },
  ]);

  pi.registerTool({
    name: "delegate", label: "Delegate", exposure: "model-only",
    description: "Delegate tasks in parallel. New ids require persona and task; reuse an id to resume. Omit task to wake without a prompt. Total output across all tasks is capped at 2000 lines / 50KB (split across tasks).",
    parameters: Parameters,
    async execute(_id, params, signal, onUpdate, ctx) {
      context = ctx;
      await discover(ctx);
      currentPersona();
      if (new Set(params.tasks.map((task) => task.id)).size !== params.tasks.length) throw new Error("each parallel task needs a different id");
      const results = new Map<string, ChildResult>();
      const progress = () => onUpdate?.({
        content: [{ type: "text", text: params.tasks.map((task) => `${task.id}: ${results.get(task.id)?.status ?? "running"}`).join("\n") }],
        details: { results: [...results.values()] },
      });
      progress();
      const available = availablePersonas;
      const completed = await Promise.all(params.tasks.map(async (task): Promise<ChildResult> => {
        const result = await subagents.delegate(task, available, signal).catch((error: unknown): ChildResult => ({
          id: task.id, persona: task.persona ?? "", status: "error", output: error instanceof Error ? error.message : String(error), sessionFile: "",
        }));
        results.set(task.id, result);
        progress();
        return result;
      }));
      const truncated = truncateHead(completed.map((result) => {
        const cut = truncateHead(result.output, {
          maxLines: Math.max(1, Math.floor(1900 / completed.length)),
          maxBytes: Math.max(1, Math.floor(46000 / completed.length)),
        });
        return `${result.id} · ${result.persona} · ${result.status}\n${cut.content}${cut.truncated ? `\n[truncated; full session: ${result.sessionFile}]` : ""}`;
      }).join("\n\n"));
      return {
        content: [{ type: "text", text: truncated.content + (truncated.truncated ? "\n[truncated; full results in details and /subagents]" : "") }],
        details: { results: completed },
        isError: completed.some((result) => result.status === "error"),
      };
    },
    renderCall(args, theme) {
      const ids = args.tasks.map((task) => task.id).join(", ") || "…";
      return new Text(theme.fg("toolTitle", "delegate ") + ids, 0, 0);
    },
    renderResult(result, options, theme) {
      if (options.expanded) return new Text(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"), 0, 0);
      const details = (result.details as Record<string, unknown> | undefined)?.results as ChildResult[] | undefined;
      const text = (details ?? []).map((child) => `${child.id} · ${child.persona} · ${theme.fg(child.status === "error" ? "error" : "muted", child.status)}`).join("\n");
      return new Text(text, 0, 0);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    pipeline.reset();
    try {
      config = await readSection("agents");
      await discover(ctx);
      restoreStored(ctx);
    } catch (error) {
      ctx.ui.notify(String(error), "error");
    }
  });

  pipeline.setPersona((): PersonaPromptInput => ({ persona: currentPersona(), available: availablePersonas }));
  pi.on("before_agent_start", (_event, ctx) => { context = ctx; });

  pi.on("tool_call", (event) => {
    const persona = findMain(state.name);
    const reason = state.name && !persona ? `main persona is unavailable: ${state.name}` : persona ? blockedToolReason(persona, event.toolName, event.input) : undefined;
    return reason ? { block: true, reason } : undefined;
  });

  pi.on("session_tree", (_event, ctx) => {
    context = ctx;
    pipeline.reset();
    restoreStored(ctx);
  });
  pi.on("session_shutdown", () => subagents.close());
}

export const subsystem: Subsystem = { id: "agents", init: (runtime) => installAgents(runtime.pi, runtime.prompt) };
