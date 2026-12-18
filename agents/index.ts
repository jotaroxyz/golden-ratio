import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  getAgentDir, truncateHead,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { readConfig, updateConfig } from "../config.ts";
import { applyPromptInputs, contributePromptInputs, type PromptInputs } from "../prompt.ts";
import { contributeSettings } from "../settings.ts";
import { isRecord, sameTools } from "../util.ts";
import { childPersonas, loadPersonas, mainPersonas, type Persona } from "./personas.ts";
import { blockedToolReason, PERSONA_SECTION, personaPromptSection, personaToolSelection, SUBAGENTS_SECTION } from "./policy.ts";
import { Subagents, type ChildResult } from "./subagents.ts";
import { pickPersona } from "./picker.ts";
import { showSubagents } from "./window.ts";

const PERSONA_STATE = "golden-ratio:persona";
const TaskSchema = Type.Object({
  id: Type.String({ description: "new or existing subagent id" }),
  persona: Type.Optional(Type.String({ description: "required for new ids" })),
  task: Type.Optional(Type.String({ description: "task or follow-up; omit to wake an existing id" })),
});
const Parameters = Type.Object({ tasks: Type.Array(TaskSchema, { minItems: 1 }) });

interface PersonaState { name?: string; previousTools?: string[]; }

export default function agents(pi: ExtensionAPI): void {
  let context: ExtensionContext;
  let personas: Persona[] = [];
  let state: PersonaState = {};
  let unavailableNotified = "";
  let config: { directory?: string; persona?: string } = {};
  const subagents = new Subagents(pi, () => context);

  const directory = () => {
    const value = config.directory;
    if (!value) return join(getAgentDir(), "agents");
    if (value === "~") return homedir();
    if (/^~[\\/]/.test(value)) return resolve(homedir(), value.slice(2));
    return isAbsolute(value) ? value : resolve(getAgentDir(), value);
  };

  function resolved(): { persona?: Persona; unavailable?: string } {
    if (!state.name) return {};
    const persona = mainPersonas(personas).find((candidate) => candidate.name === state.name);
    return persona ? { persona } : { unavailable: state.name };
  }

  const setTools = (tools: readonly string[]) => {
    if (!sameTools(pi.getActiveTools(), tools)) pi.setActiveTools([...tools]);
  };

  function applyState(next: PersonaState, ctx: ExtensionContext): void {
    const { name, previousTools } = next;
    const persona = name ? mainPersonas(personas).find((candidate) => candidate.name === name) : undefined;
    if (!name) {
      if (previousTools) setTools(previousTools);
      state = {};
      unavailableNotified = "";
    } else if (persona?.tools) {
      state = { name, previousTools: previousTools ?? pi.getActiveTools() };
      setTools(persona.tools);
      unavailableNotified = "";
    } else if (persona) {
      // A persona without a tool list is a filter that does not narrow anything, so the host set is authoritative.
      state = { name };
      if (previousTools) setTools(previousTools);
      unavailableNotified = "";
    } else {
      state = { ...(previousTools ? { previousTools } : {}), name };
      setTools([]);
      if (unavailableNotified !== name) ctx.ui.notify(`main persona is unavailable: ${name}`, "error");
      unavailableNotified = name;
    }
    ctx.ui.setStatus(PERSONA_STATE, name);
  }

  async function discover(ctx: ExtensionContext): Promise<void> {
    const loaded = await loadPersonas(directory());
    personas = loaded.personas;
    applyState(state, ctx);
    for (const error of loaded.errors) ctx.ui.notify(error, "error");
  }

  function apply(name: string | undefined, ctx: ExtensionContext): void {
    const persona = name ? mainPersonas(personas).find((candidate) => candidate.name === name) : undefined;
    if (name && !persona) throw new Error(`unknown main persona: ${name}`);
    // Only a persona that declares tools needs a restore baseline; clearing it restores that baseline.
    const previousTools = persona?.tools ? state.previousTools ?? pi.getActiveTools() : state.previousTools;
    applyState({ ...(name ? { name } : {}), ...(previousTools ? { previousTools } : {}) }, ctx);
    pi.appendEntry(PERSONA_STATE, state);
  }

  function restore(ctx: ExtensionContext): void {
    const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === PERSONA_STATE);
    const stored = entry?.type === "custom" ? entry.data as PersonaState : undefined;
    applyState(stored ?? { name: config.persona }, ctx);
  }

  function currentPersona(): Persona | undefined {
    const { persona, unavailable } = resolved();
    if (unavailable) throw new Error(`main persona is unavailable: ${unavailable}`);
    return persona;
  }

  async function choose(ctx: ExtensionCommandContext): Promise<void> {
    await discover(ctx);
    if (!ctx.hasUI) return;
    const choice = await pickPersona(ctx, mainPersonas(personas), state.name);
    if (choice !== undefined) apply(choice || undefined, ctx);
  }

  pi.registerCommand("persona", {
    description: "select a main-agent persona",
    getArgumentCompletions: (prefix) => {
      const choices = ["none", ...mainPersonas(personas).map((persona) => persona.name)].filter((name) => name.startsWith(prefix));
      return choices.map((name) => ({ value: name, label: name, description: personas.find((persona) => persona.name === name)?.description }));
    },
    handler: async (args, ctx) => {
      try {
        if (args.trim()) {
          await discover(ctx);
          apply(args.trim() === "none" ? undefined : args.trim(), ctx);
        } else await choose(ctx);
      } catch (error) { ctx.ui.notify(String(error), "error"); }
    },
  });

  pi.registerCommand("subagents", {
    description: "view, resume, or interrupt subagents",
    handler: async (_args, ctx) => { await showSubagents(subagents, ctx, pi.getSettings().hideThinkingBlock ?? true); },
  });

  contributeSettings(pi, [
    { id: "agents.persona", label: "persona", open: choose },
    {
      id: "agents.default", label: "default persona",
      open: async (ctx) => {
        await discover(ctx);
        const choice = await pickPersona(ctx, mainPersonas(personas), config.persona, "default persona");
        if (choice === undefined) return;
        config.persona = choice || undefined;
        await updateConfig("agents", { persona: config.persona });
      },
    },
    {
      id: "agents.directory", label: "agent-files directory",
      open: async (ctx) => {
        const value = await ctx.ui.input("agent-files directory", directory());
        if (value === undefined) return;
        config.directory = value.trim() || undefined;
        await updateConfig("agents", { directory: config.directory });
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
      const ids = params.tasks.map((task) => task.id);
      if (new Set(ids).size !== ids.length) throw new Error("each parallel task needs a different id");
      const results = new Map<string, ChildResult>();
      const progress = () => onUpdate?.({
        content: [{ type: "text", text: params.tasks.map((task) => `${task.id}: ${results.get(task.id)?.status ?? "running"}`).join("\n") }],
        details: { results: [...results.values()] },
      });
      progress();
      const completed = await Promise.all(params.tasks.map(async (task): Promise<ChildResult> => {
        let result: ChildResult;
        try { result = await subagents.delegate(task, childPersonas(personas), signal); }
        catch (error) {
          result = { id: task.id, persona: task.persona ?? "", status: "error", output: error instanceof Error ? error.message : String(error), sessionFile: "" };
        }
        results.set(task.id, result);
        progress();
        return result;
      }));
      const output = completed.map((result) => {
        const truncated = truncateHead(result.output, { maxLines: Math.max(1, Math.floor(1900 / completed.length)), maxBytes: Math.max(1, Math.floor(46000 / completed.length)) });
        return `${result.id} · ${result.persona} · ${result.status}\n${truncated.content}${truncated.truncated ? `\n[truncated; full session: ${result.sessionFile}]` : ""}`;
      }).join("\n\n");
      const truncated = truncateHead(output);
      return {
        content: [{ type: "text", text: truncated.content + (truncated.truncated ? "\n[truncated; full results in details and /subagents]" : "") }],
        details: { results: completed },
        isError: completed.some((result) => result.status === "error"),
      };
    },
    renderCall(args: Partial<Static<typeof Parameters>>, theme) {
      const ids = args.tasks?.map((task) => task.id).join(", ") || "…";
      return new Text(theme.fg("toolTitle", "delegate ") + ids, 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      if (expanded) return new Text(result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"), 0, 0);
      const details = result.details as { results: ChildResult[] } | undefined;
      return new Text((details?.results ?? []).map((child) => `${child.id} · ${child.persona} · ${theme.fg(child.status === "error" ? "error" : "muted", child.status)}`).join("\n"), 0, 0);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    try {
      const section = (await readConfig()).agents ?? {};
      if (!isRecord(section)) throw new Error("agents config must be an object");
      const stored = section;
      if (stored.directory !== undefined && typeof stored.directory !== "string") throw new Error("agents.directory must be a string");
      if (stored.persona !== undefined && typeof stored.persona !== "string") throw new Error("agents.persona must be a string");
      config = { directory: stored.directory, persona: stored.persona };
      await discover(ctx);
      restore(ctx);
      subagents.restore();
    } catch (error) { ctx.ui.notify(String(error), "error"); }
  });

  function applyPersonaPrompt(options: PromptInputs): void {
    const selected = currentPersona();
    if (selected) {
      options.sections[PERSONA_SECTION] = personaPromptSection(selected);
      const tools = personaToolSelection(selected);
      if (tools) options.selectedTools = tools;
    } else delete options.sections[PERSONA_SECTION];
    const available = childPersonas(personas);
    if (available.length && (!selected?.tools || selected.tools.includes("delegate"))) {
      options.sections[SUBAGENTS_SECTION] = available.map((persona) => `${persona.name}${persona.description ? `: ${persona.description}` : ""}`).join("\n");
    } else delete options.sections[SUBAGENTS_SECTION];
  }

  contributePromptInputs(pi, applyPersonaPrompt);
  pi.on("before_agent_start", (event, ctx) => {
    context = ctx;
    applyPromptInputs(pi, event.systemPromptOptions);
  });

  pi.on("tool_call", (event) => {
    const { persona, unavailable } = resolved();
    const reason = unavailable
      ? `main persona is unavailable: ${unavailable}`
      : persona ? blockedToolReason(persona, event.toolName, event.input) : undefined;
    if (reason) return { block: true, reason };
  });

  pi.on("session_tree", async (_event, ctx) => {
    await subagents.close();
    context = ctx;
    restore(ctx);
    subagents.restore();
  });
  pi.on("session_shutdown", async () => { await subagents.close(); });
}
