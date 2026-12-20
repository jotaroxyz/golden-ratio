import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PromptPipeline } from "../prompt.ts";
import { createPromptProfileAdapter } from "../system-prompt/profile.ts";
import { WAKE } from "../session.ts";
import { modelContextFilter } from "../session-facts.ts";
import { checkTool } from "./capabilities.ts";
import { capabilityPrompt, type Persona } from "./personas.ts";

export const PERSONA_SECTION = "golden_ratio_persona";
export const SUBAGENTS_SECTION = "golden_ratio_subagents";
export const SUBAGENT_BLOCKED_TOOLS = ["delegate", "subagent"] as const;
export const SUBAGENT_NOTE = "you are a subagent. complete the assigned task without delegating to other agents.";

const ownDir = dirname(fileURLToPath(import.meta.url));
const ownExtensions = new Set([
  resolve(ownDir, "../index.ts"),
  resolve(ownDir, "index.ts"),
]);

/** True for golden-ratio entry modules that a child session must not load again. */
export function isOwnExtension(resolvedPath: string): boolean {
  return ownExtensions.has(resolve(resolvedPath));
}

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_BLOCKED_TOOLS.some((tool) => tool === name);
}

export function personaPromptSection(persona: Persona, note?: string): string {
  return [persona.prompt, capabilityPrompt(persona), note].filter(Boolean).join("\n\n");
}

export function personaToolSelection(persona: Persona, subagent = false): string[] | undefined {
  if (!persona.tools) return undefined;
  return subagent ? persona.tools.filter((name) => !isSubagentTool(name)) : [...persona.tools];
}

export function blockedToolReason(
  persona: Persona,
  name: string,
  input: Record<string, unknown>,
  subagent = false,
): string | undefined {
  if (subagent && isSubagentTool(name)) return "subagents cannot delegate";
  return checkTool(persona, name, input);
}

/**
 * The composition rule for delegated child sessions: inherit host extensions except
 * golden-ratio's own entry modules, drop synthetic wake messages, and layer the child
 * persona and delegation block onto the shared prompt pipeline.
 */
export interface SubagentComposition {
  /** Extension paths excluded from the child's inherited host extension set. */
  excludes(resolvedPath: string): boolean;
  /** Install child-only hooks on the shared prompt pipeline. */
  install(pi: ExtensionAPI, pipeline: PromptPipeline): void;
  /** Tools excluded from child sessions. */
  readonly excludedTools: readonly string[];
}

export function subagentComposition(persona: Persona): SubagentComposition {
  return {
    excludes: isOwnExtension,
    excludedTools: SUBAGENT_BLOCKED_TOOLS,
    install(pi, pipeline) {
      pi.on("context", (event) => ({
        messages: event.messages.filter(modelContextFilter([WAKE])),
      }));
      pipeline.setPersona(() => ({ persona, subagent: true }));
      pipeline.setProfile(createPromptProfileAdapter());
      pi.on("tool_call", (event) => {
        const reason = blockedToolReason(persona, event.toolName, event.input, true);
        if (reason) return { block: true, reason };
      });
    },
  };
}
