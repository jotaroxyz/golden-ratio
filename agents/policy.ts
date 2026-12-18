import { checkTool } from "./capabilities.ts";
import { capabilityPrompt, type Persona } from "./personas.ts";

export const PERSONA_SECTION = "golden_ratio_persona";
export const SUBAGENTS_SECTION = "golden_ratio_subagents";
export const SUBAGENT_BLOCKED_TOOLS = ["delegate", "subagent"] as const;

export function isSubagentTool(name: string): boolean {
  return (SUBAGENT_BLOCKED_TOOLS as readonly string[]).includes(name);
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
