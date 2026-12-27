import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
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
import { isRecord, sameTools } from "../util.ts";
import { PERSONA_STATE, isPersonaState, lastCustomEntryData, type PersonaState } from "../session.ts";
import { sanitizeTerminal, singleLine } from "../tui/text.ts";
import { childPersonas, loadPersonas, mainPersonas, type Capabilities, type Persona } from "./personas.ts";
import { THINKING_LEVEL_OPTIONS, modelReference, resolveModel, type ChatModel } from "./model.ts";
import { autoResumeEnabled } from "../qol/auto-resume.ts";
import { guardPersonaToolCall } from "./policy.ts";
import { Subagents, type ChildResult } from "./subagents.ts";
import { pickPersona } from "./picker.ts";
import { showSubagents } from "./window.ts";

const ThinkingSchema = Type.Union(THINKING_LEVEL_OPTIONS.map((level) => Type.Literal(level)), {
  description: "reasoning level; defaults to the parent level",
});
const TaskSchema = Type.Object({
  id: Type.String({ description: "new or existing subagent id" }),
  persona: Type.Optional(Type.String({ description: "required for new ids" })),
  task: Type.Optional(Type.String({ description: "task or follow-up; omit to wake an existing id" })),
  model: Type.Optional(Type.String({ description: "model id or provider/model; defaults to the parent model" })),
  thinking: Type.Optional(ThinkingSchema),
});
const Parameters = Type.Object({ tasks: Type.Array(TaskSchema, { minItems: 1 }) });

/** Session entry storing the unrestricted host tool baseline as `{ tools: string[] }`. */
export const TOOL_BASELINE = "golden-ratio:tool-baseline";

export interface AgentsConfig {
  directory?: string;
  persona?: string;
}

function toolBaselineOf(value: unknown): string[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.tools)) return undefined;
  if (!value.tools.every((tool) => typeof tool === "string")) return undefined;
  return [...new Set(value.tools)];
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value !== undefined && typeof value !== "string") throw new Error(`agents.${field} must be a string`);
  return value;
}

export const agentsConfigSchema: ConfigSection<AgentsConfig> = {
  parse(value) {
    const stored = value ?? {};
    if (!isRecord(stored)) throw new Error("agents config must be an object");
    const persona = stored.persona !== undefined ? stored.persona : stored.default;
    return { directory: optionalString(stored.directory, "directory"), persona: optionalString(persona, "persona") };
  },
  serialize: (value) => ({ directory: value.directory, persona: value.persona }),
};
defineConfigSection("agents", agentsConfigSchema);

export default function agents(pi: ExtensionAPI): void {
  installAgents(pi, usePromptPipeline(pi));
}

export function installAgents(pi: ExtensionAPI, pipeline: PromptPipeline): void {
  let context: ExtensionContext;
  let unavailableNotified = "";
  let personas: Persona[] = [];
  let availablePersonas: Persona[] = [];
  let state: PersonaState = {};
  let previousModel: string | undefined;
  let previousThinking: ThinkingLevel | undefined;
  let failedPersonaName: string | undefined;
  let activationNotified = "";
  let config: AgentsConfig = {};
  let baselineTools: string[] | undefined;
  let persistedBaseline: string[] | undefined;
  let restoredStoredBaseline = false;
  let ownedTools: string[] | undefined;
  const mainCapabilities = (): Capabilities | undefined => {
    if (!state.name) return undefined;
    if (failedPersonaName === state.name) return { tools: [], bash: null };
    const persona = findMain(state.name);
    return persona ? { tools: persona.tools, bash: persona.bash } : { tools: [], bash: null };
  };
  const subagents = new Subagents(pi, () => context, autoResumeEnabled, mainCapabilities);

  function notifyError(ctx: ExtensionContext, error: unknown): void {
    const message = singleLine(String(error));
    if (message) ctx.ui.notify(message, "error");
  }

  function directory() {
    const value = config.directory;
    if (!value) return join(getAgentDir(), "agents");
    if (value === "~") return homedir();
    if (/^~[\\/]/.test(value)) return resolve(homedir(), value.slice(2));
    return isAbsolute(value) ? value : resolve(getAgentDir(), value);
  }

  const findMain = (name?: string) => (name ? personas.find((candidate) => candidate.name === name && candidate.mode !== "subagent") : undefined);

  function persistBaseline(): void {
    if (baselineTools === undefined) return;
    if (persistedBaseline !== undefined && sameTools(persistedBaseline, baselineTools)) return;
    persistedBaseline = [...baselineTools];
    pi.appendEntry(TOOL_BASELINE, { tools: [...baselineTools] });
  }

  function unrestrictedToolsActive(): boolean {
    if (ownedTools !== undefined) return false;
    if (!state.name) return true;
    if (failedPersonaName === state.name) return false;
    const persona = findMain(state.name);
    return persona !== undefined && persona.tools === null;
  }

  /** Record user-driven tool changes made while no restricted persona owns the tool set. */
  function syncBaseline(): void {
    if (!unrestrictedToolsActive()) return;
    const current = pi.getActiveTools();
    if (baselineTools === undefined || !sameTools(baselineTools, current)) {
      baselineTools = [...current];
      persistBaseline();
    } else if (persistedBaseline === undefined || !sameTools(persistedBaseline, baselineTools)) {
      persistBaseline();
    }
  }

  function applyToolState(name: string | undefined, ctx: ExtensionContext, unavailable: boolean, notifyUnavailable = unavailable): void {
    const persona = name ? findMain(name) : undefined;
    const restricted = unavailable || (persona !== undefined && persona.tools !== null);
    if (restricted) {
      const target = unavailable ? [] : [...persona!.tools!];
      if (ownedTools === undefined && baselineTools === undefined) baselineTools = [...pi.getActiveTools()];
      if (ownedTools === undefined) persistBaseline();
      ownedTools = target;
      pipeline.setActiveTools(target);
    } else if (ownedTools !== undefined) {
      const restore = baselineTools;
      ownedTools = undefined;
      if (restore !== undefined) pipeline.setActiveTools(restore);
    }
    state = name ? { name } : {};
    if (notifyUnavailable && name && unavailableNotified !== name) notifyError(ctx, `main persona is unavailable: ${name}`);
    unavailableNotified = notifyUnavailable && name ? name : "";
    ctx.ui.setStatus(PERSONA_STATE, name ? singleLine(name) : undefined);
  }

  function persistPersonaState(): void {
    const entry: PersonaState = {};
    if (state.name) entry.name = state.name;
    if (previousModel !== undefined) entry.previousModel = previousModel;
    if (previousThinking !== undefined) entry.previousThinking = previousThinking;
    pi.appendEntry(PERSONA_STATE, entry);
  }

  function personaTarget(
    ctx: ExtensionContext,
    persona: Persona | undefined,
    previous: { model?: string; thinking?: ThinkingLevel },
  ): { model?: ChatModel; thinking?: ThinkingLevel } {
    const reference = persona?.model ?? previous.model;
    let model: ChatModel | undefined;
    if (reference) {
      try { model = resolveModel(ctx.modelRegistry, reference); }
      catch (error) {
        if (persona?.model) throw error;
        model = undefined;
      }
    }
    return { model, thinking: persona?.thinking ?? previous.thinking };
  }

  async function activate(
    ctx: ExtensionContext,
    target: { model?: ChatModel; thinking?: ThinkingLevel },
    strict: boolean,
  ): Promise<void> {
    if (target.model) {
      const current = ctx.model;
      if (!current || current.provider !== target.model.provider || current.id !== target.model.id) {
        if (!await pi.setModel(target.model)) {
          if (strict) throw new Error(`model authentication unavailable: ${modelReference(target.model)}`);
          return;
        }
      }
    }
    if (target.thinking !== undefined && pi.getThinkingLevel() !== target.thinking) pi.setThinkingLevel(target.thinking);
  }

  async function applyState(next: PersonaState, ctx: ExtensionContext, persist = false, failClosed = true): Promise<void> {
    const name = next.name;
    const persona = name ? findMain(name) : undefined;
    const unavailable = !!name && !persona;
    let activationFailed = false;
    if (!unavailable) {
      const override = Boolean(persona?.model || persona?.thinking);
      const nextPreviousModel = override ? previousModel ?? (ctx.model ? modelReference(ctx.model) : undefined) : previousModel;
      const nextPreviousThinking = override ? previousThinking ?? pi.getThinkingLevel() : previousThinking;
      try {
        const target = personaTarget(ctx, persona, { model: nextPreviousModel, thinking: nextPreviousThinking });
        await activate(ctx, target, Boolean(persona?.model));
        previousModel = nextPreviousModel;
        previousThinking = nextPreviousThinking;
        failedPersonaName = undefined;
        activationNotified = "";
        if (!name) {
          previousModel = undefined;
          previousThinking = undefined;
        }
      } catch (error) {
        if (!failClosed) throw error;
        activationFailed = true;
        failedPersonaName = name;
        previousModel = nextPreviousModel;
        previousThinking = nextPreviousThinking;
        const message = singleLine(String(error));
        const key = `${name ?? ""}\0${message}`;
        if (message && activationNotified !== key) {
          ctx.ui.notify(message, "error");
          activationNotified = key;
        }
      }
    }
    applyToolState(name, ctx, unavailable || activationFailed, unavailable);
    if (persist && !activationFailed) persistPersonaState();
  }

  async function applyName(name: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (name && !findMain(name)) throw new Error(`unknown main persona: ${name}`);
    syncBaseline();
    await applyState(name ? { name } : {}, ctx, true, false);
  }

  async function refreshCatalog(ctx: ExtensionContext): Promise<void> {
    try {
      const loaded = await loadPersonas(directory());
      personas = loaded.personas;
      availablePersonas = childPersonas(personas);
      for (const error of loaded.errors) notifyError(ctx, error);
    } catch (error) {
      personas = [];
      availablePersonas = [];
      notifyError(ctx, error);
    }
  }

  async function discover(ctx: ExtensionContext): Promise<void> {
    await refreshCatalog(ctx);
    syncBaseline();
    await applyState(state, ctx);
  }

  function currentPersona(): Persona | undefined {
    const persona = state.name ? findMain(state.name) : undefined;
    if (state.name && (!persona || failedPersonaName === state.name)) throw new Error(`main persona is unavailable: ${singleLine(state.name)}`);
    return persona;
  }

  async function choose(ctx: ExtensionCommandContext): Promise<void> {
    await discover(ctx);
    if (!ctx.hasUI) return;
    const choice = await pickPersona(ctx, mainPersonas(personas), state.name);
    if (choice !== undefined) await applyName(choice || undefined, ctx);
  }

  async function restore(ctx: ExtensionContext): Promise<void> {
    try {
      config = await readSection("agents");
    } catch (error) {
      config = {};
      notifyError(ctx, error);
    }
    await refreshCatalog(ctx);
    const branch = ctx.sessionManager.getBranch();
    const stored = lastCustomEntryData(branch, PERSONA_STATE);
    const storedBaseline = toolBaselineOf(lastCustomEntryData(branch, TOOL_BASELINE));
    if (storedBaseline !== undefined) {
      baselineTools = storedBaseline;
      persistedBaseline = [...storedBaseline];
      restoredStoredBaseline = true;
    } else {
      if (restoredStoredBaseline) baselineTools = undefined;
      persistedBaseline = undefined;
      restoredStoredBaseline = false;
    }
    let next: PersonaState = {};
    failedPersonaName = undefined;
    activationNotified = "";
    if (isPersonaState(stored)) {
      next = stored.name ? { name: stored.name } : {};
      if (stored.previousModel !== undefined) previousModel = stored.previousModel;
      if (stored.previousThinking !== undefined) previousThinking = stored.previousThinking;
    } else if (config.persona) {
      next = { name: config.persona };
    }
    try {
      await applyState(next, ctx);
      if (unrestrictedToolsActive()) syncBaseline();
      else persistBaseline();
    } catch (error) {
      notifyError(ctx, error);
    }
    try {
      subagents.restore();
    } catch (error) {
      notifyError(ctx, error);
    }
  }

  pi.registerCommand("persona", {
    description: "select a main-agent persona",
    getArgumentCompletions: (prefix) => {
      const choices = ["none", ...mainPersonas(personas).map((persona) => persona.name)].filter((name) => name.startsWith(prefix));
      return choices.map((name) => {
        const persona = name === "none" ? undefined : mainPersonas(personas).find((candidate) => candidate.name === name);
        return { value: name, label: name, description: persona?.description ? singleLine(persona.description) : undefined };
      });
    },
    async handler(args, ctx) {
      try {
        if (args.trim()) {
          await discover(ctx);
          await applyName(args.trim() === "none" ? undefined : args.trim(), ctx);
        } else await choose(ctx);
      } catch (error) { notifyError(ctx, error); }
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
        if (choice === undefined) return;
        config = await updateSection("agents", { persona: choice || undefined });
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
      const ids = singleLine(args.tasks.map((task) => task.id).join(", ")) || "…";
      return new Text(theme.fg("toolTitle", "delegate ") + ids, 0, 0);
    },
    renderResult(result, options, theme) {
      if (options.expanded) {
        const text = sanitizeTerminal(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"));
        return new Text(text, 0, 0);
      }
      const details = (result.details as Record<string, unknown> | undefined)?.results as ChildResult[] | undefined;
      const text = (details ?? []).map((child) => `${singleLine(child.id)} · ${singleLine(child.persona)} · ${theme.fg(child.status === "error" ? "error" : "muted", singleLine(child.status))}`).join("\n");
      return new Text(text, 0, 0);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    pipeline.reset();
    await restore(ctx);
  });

  pipeline.setPersona((): PersonaPromptInput => ({ persona: currentPersona(), available: availablePersonas }));
  pi.on("before_agent_start", (_event, ctx) => {
    context = ctx;
    syncBaseline();
  });
  pi.on("agent_start", () => syncBaseline());

  pi.on("tool_call", (event) => {
    syncBaseline();
    const persona = state.name ? findMain(state.name) : undefined;
    const reason = state.name && (!persona || failedPersonaName === state.name)
      ? `main persona is unavailable: ${singleLine(state.name)}`
      : persona ? guardPersonaToolCall(persona, event.toolName, event.input) : undefined;
    return reason ? { block: true, reason: singleLine(reason) } : undefined;
  });

  pi.on("session_tree", async (_event, ctx) => {
    context = ctx;
    pipeline.reset();
    await restore(ctx);
  });
  pi.on("session_shutdown", () => subagents.close());
}

export const subsystem: Subsystem = { id: "agents", init: (runtime) => installAgents(runtime.pi, runtime.prompt) };
