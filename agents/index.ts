import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  getAgentDir, truncateHead,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { readConfig, updateConfig } from "../config.ts";
import { contributePromptInputs, type PromptInputs } from "../prompt.ts";
import { contributeSettings } from "../settings.ts";
import { checkTool } from "./capabilities.ts";
import { capabilityPrompt, childPersonas, loadPersonas, mainPersonas, type Persona } from "./personas.ts";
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
  let selected: Persona | undefined;
  let selectedName: string | undefined;
  let previousTools: string[] | undefined;
  let config: { directory?: string; persona?: string } = {};
  const subagents = new Subagents(pi, () => context);

  const directory = () => {
    const value = config.directory;
    if (!value) return join(getAgentDir(), "agents");
    if (value === "~") return homedir();
    if (/^~[\\/]/.test(value)) return resolve(homedir(), value.slice(2));
    return isAbsolute(value) ? value : resolve(getAgentDir(), value);
  };

  async function discover(ctx: ExtensionContext): Promise<void> {
    const loaded = await loadPersonas(directory());
    personas = loaded.personas;
    for (const error of loaded.errors) ctx.ui.notify(error, "error");
  }

  function apply(name: string | undefined, ctx: ExtensionContext, persist: boolean): void {
    const persona = mainPersonas(personas).find((candidate) => candidate.name === name);
    if (name && !persona) throw new Error(`unknown main persona: ${name}`);
    if (!selectedName && name) previousTools = pi.getActiveTools();
    selectedName = name;
    selected = persona;
    if (persona?.tools) pi.setActiveTools(persona.tools);
    else if (previousTools) pi.setActiveTools(previousTools);
    if (!name) previousTools = undefined;
    if (persist) pi.appendEntry(PERSONA_STATE, { name, previousTools } satisfies PersonaState);
    ctx.ui.setStatus(PERSONA_STATE, name);
  }

  function restore(ctx: ExtensionContext): void {
    const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === PERSONA_STATE);
    const state = entry?.type === "custom" ? entry.data as PersonaState : undefined;
    const priorTools = previousTools;
    previousTools = state?.previousTools;
    selectedName = state?.name ?? (state ? undefined : config.persona);
    selected = mainPersonas(personas).find((persona) => persona.name === selectedName);
    if (selectedName && !previousTools) previousTools = pi.getActiveTools();
    const tools = selected?.tools ?? previousTools ?? priorTools;
    if (selectedName && !selected) {
      ctx.ui.notify(`main persona is unavailable: ${selectedName}`, "error");
      pi.setActiveTools([]);
    } else if (tools) pi.setActiveTools(tools);
    ctx.ui.setStatus(PERSONA_STATE, selectedName);
  }

  async function choose(ctx: ExtensionCommandContext): Promise<void> {
    await discover(ctx);
    if (!ctx.hasUI) return;
    const choice = await pickPersona(ctx, mainPersonas(personas), selectedName);
    if (choice !== undefined) apply(choice || undefined, ctx, true);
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
          apply(args.trim() === "none" ? undefined : args.trim(), ctx, true);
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
    description: "Delegate tasks in parallel. New ids require persona and task; reuse an id to resume. Omit task to wake without a prompt. Output is capped at 2000 lines / 50KB.",
    parameters: Parameters,
    async execute(_id, params, signal, onUpdate, ctx) {
      context = ctx;
      await discover(ctx);
      if (selectedName) {
        selected = mainPersonas(personas).find((persona) => persona.name === selectedName);
        if (!selected) throw new Error(`main persona is unavailable: ${selectedName}`);
      }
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
      if (typeof section !== "object" || Array.isArray(section)) throw new Error("agents config must be an object");
      const stored = section as Record<string, unknown>;
      if (stored.directory !== undefined && typeof stored.directory !== "string") throw new Error("agents.directory must be a string");
      if (stored.persona !== undefined && typeof stored.persona !== "string") throw new Error("agents.persona must be a string");
      config = { directory: stored.directory, persona: stored.persona };
      await discover(ctx);
      restore(ctx);
      subagents.restore();
    } catch (error) { ctx.ui.notify(String(error), "error"); }
  });

  function applyPromptInputs(options: PromptInputs): void {
    if (selectedName && !selected) throw new Error(`main persona is unavailable: ${selectedName}`);
    if (selected) {
      options.sections["golden_ratio_persona"] = [selected.prompt, capabilityPrompt(selected)].filter(Boolean).join("\n\n");
      if (selected.tools) options.selectedTools = [...selected.tools];
    } else delete options.sections["golden_ratio_persona"];
    const available = childPersonas(personas);
    if (available.length && (!selected?.tools || selected.tools.includes("delegate"))) {
      options.sections["golden_ratio_subagents"] = available.map((persona) => `${persona.name}${persona.description ? `: ${persona.description}` : ""}`).join("\n");
    } else delete options.sections["golden_ratio_subagents"];
  }

  contributePromptInputs(pi, applyPromptInputs);
  pi.on("before_agent_start", (event, ctx) => {
    context = ctx;
    applyPromptInputs(event.systemPromptOptions);
  });

  pi.on("tool_call", (event) => {
    const reason = selectedName && !selected ? `main persona is unavailable: ${selectedName}` : selected && checkTool(selected, event.toolName, event.input);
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
