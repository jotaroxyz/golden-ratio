import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, SourceInfo, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PromptPipeline } from "../prompt.ts";
import { createBackgroundJobs } from "../qol/bash-process.ts";
import { registerShellQol } from "../qol/bashqol.ts";
import { bashqolEnabled } from "../qol/config.ts";
import { createPromptProfileAdapter } from "../system-prompt/profile.ts";
import { WAKE } from "../session.ts";
import { modelContextFilter } from "../session-facts.ts";
import { checkTool, guardToolCall, intersectCapabilities } from "./capabilities.ts";
import { capabilityPrompt, type Capabilities, type Persona } from "./personas.ts";

export const PERSONA_SECTION = "golden_ratio_persona";
export const SUBAGENTS_SECTION = "golden_ratio_subagents";
export const SUBAGENT_BLOCKED_TOOLS = ["delegate", "subagent"] as const;
export const SUBAGENT_NOTE = "you are a subagent. complete the assigned task without delegating to other agents.";

const ownDir = dirname(fileURLToPath(import.meta.url));
const ownRoot = resolve(ownDir, "..");

const canonicalPaths = new Map<string, string>();

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const cached = canonicalPaths.get(absolute);
  if (cached !== undefined) return cached;
  let canonical = absolute;
  try {
    canonical = realpathSync(absolute);
  } catch { /* missing paths are compared by their resolved location */ }
  canonicalPaths.set(absolute, canonical);
  return canonical;
}

const ownPackageRoot = canonicalPath(ownRoot);

function pathWithin(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function realPath(path: string | undefined, baseDir?: string): string | undefined {
  if (!path || path.startsWith("<") || path.startsWith("builtin:")) return undefined;
  return canonicalPath(isAbsolute(path) ? path : resolve(baseDir ?? process.cwd(), path));
}

const ownExtensions = new Map<string, boolean>();

/** True for any golden-ratio entry module that a child session must not load again. */
export function isOwnExtension(resolvedPath: string, sourceInfo?: Pick<SourceInfo, "path" | "baseDir">): boolean {
  const baseDir = sourceInfo?.baseDir;
  const key = `${resolvedPath}\0${sourceInfo?.path ?? "\0"}\0${baseDir ?? "\0"}`;
  const cached = ownExtensions.get(key);
  if (cached !== undefined) return cached;
  const paths = new Set([
    realPath(resolvedPath, baseDir),
    realPath(sourceInfo?.path, baseDir),
    realPath(baseDir),
  ]);
  const own = [...paths].some((path) => path !== undefined && pathWithin(ownPackageRoot, path));
  ownExtensions.set(key, own);
  return own;
}

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_BLOCKED_TOOLS.some((tool) => tool === name);
}

export function personaPromptSection(persona: Persona, note?: string, effectiveTools?: readonly string[]): string {
  return [persona.prompt, capabilityPrompt(persona, effectiveTools), note].filter(Boolean).join("\n\n");
}

export function personaToolSelection(persona: Persona, subagent = false): string[] | undefined {
  return persona.tools ? (subagent ? persona.tools.filter((name) => !isSubagentTool(name)) : [...persona.tools]) : undefined;
}

/** Pure capability check for one persona; restricted bash input is not rewritten. */
export function blockedToolReason(
  persona: Persona,
  name: string,
  input: Record<string, unknown>,
  subagent = false,
): string | undefined {
  return subagent && isSubagentTool(name) ? "subagents cannot delegate" : checkTool(persona, name, input);
}

/**
 * Enforce one persona for a live tool call: validate tools and bash allowlists, then rewrite
 * allowed restricted bash input.command in place to use the sanitized trusted PATH.
 */
export function guardPersonaToolCall(
  persona: Persona,
  name: string,
  input: Record<string, unknown>,
  subagent = false,
): string | undefined {
  if (subagent && isSubagentTool(name)) return "subagents cannot delegate";
  return guardToolCall(persona, name, input);
}

/** Effective capabilities after intersecting a parent's restrictions with a child persona's. */
export function composedCapabilities(parent: Capabilities | undefined, child: Capabilities): Capabilities {
  return intersectCapabilities(parent, child);
}

/**
 * Tool names a delegated child may activate after intersecting parent and child tools.
 * Returns undefined when both sides leave tools unrestricted.
 */
export function composedToolSelection(
  parent: Capabilities | undefined,
  persona: Persona,
  subagent = false,
): string[] | undefined {
  const tools = composedCapabilities(parent, persona).tools;
  if (tools === null) return undefined;
  const selected = subagent ? tools.filter((name) => !isSubagentTool(name)) : tools;
  return [...selected];
}

/**
 * Pure parent+child check for a tool call. Pass the active main persona as parent and the
 * delegated child persona as child; subagent=true also blocks delegation tools.
 */
export function composedBlockedToolReason(
  parent: Capabilities | undefined,
  child: Capabilities,
  name: string,
  input: Record<string, unknown>,
  subagent = false,
): string | undefined {
  if (subagent && isSubagentTool(name)) return "subagents cannot delegate";
  return checkTool(composedCapabilities(parent, child), name, input);
}

/**
 * Live parent+child guard for subagent tool_call wiring: validates the intersection of parent
 * and child tools/bash allowlists and rewrites allowed restricted bash input.command in place
 * to run with the sanitized trusted PATH. Returns a block reason when the call is not allowed.
 */
export function guardComposedToolCall(
  parent: Capabilities | undefined,
  child: Capabilities,
  name: string,
  input: Record<string, unknown>,
  subagent = false,
): string | undefined {
  if (subagent && isSubagentTool(name)) return "subagents cannot delegate";
  return guardToolCall(composedCapabilities(parent, child), name, input);
}

/**
 * The composition rule for delegated child sessions: inherit host extensions except
 * golden-ratio's own entry modules, drop synthetic wake messages, apply qol's shell
 * tweaks, and layer the child persona and delegation block onto the shared prompt pipeline.
 */
export interface SubagentComposition {
  /** Extension paths excluded from the child's inherited host extension set. */
  excludes(resolvedPath: string, sourceInfo?: Pick<SourceInfo, "path" | "baseDir">): boolean;
  /** Retained for API compatibility; shell tweaks are registered as extension tools by install(). */
  shellTools(getSettings: ExtensionAPI["getSettings"]): ToolDefinition[];
  /** Install child-only hooks on the shared prompt pipeline. */
  install(pi: ExtensionAPI, pipeline: PromptPipeline): void;
  /** Tools excluded from child sessions. */
  readonly excludedTools: readonly string[];
}

type ParentCapabilitiesSource = Capabilities | (() => Capabilities | undefined);

export function subagentComposition(
  persona: Persona,
  parentCapabilities?: ParentCapabilitiesSource,
): SubagentComposition {
  const jobs = createBackgroundJobs();
  const currentParent = (): { capabilities?: Capabilities; reason?: string } => {
    try {
      const capabilities = typeof parentCapabilities === "function" ? parentCapabilities() : parentCapabilities;
      return { capabilities };
    } catch (error) {
      return { reason: `parent capabilities are unavailable: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  return {
    excludes: (resolvedPath, sourceInfo) => isOwnExtension(resolvedPath, sourceInfo),
    excludedTools: SUBAGENT_BLOCKED_TOOLS,
    shellTools: () => [],
    install(pi, pipeline) {
      registerShellQol(pi, bashqolEnabled, jobs);
      pi.on("context", (event) => ({ messages: event.messages.filter(modelContextFilter([WAKE])) }));
      pipeline.setPersona(() => ({ persona, subagent: true }));
      pipeline.setProfile(createPromptProfileAdapter());
      pi.on("tool_call", (event) => {
        const parent = currentParent();
        if (parent.reason) return { block: true, reason: parent.reason };
        const reason = guardComposedToolCall(parent.capabilities, persona, event.toolName, event.input, true);
        return reason ? { block: true, reason } : undefined;
      });
    },
  };
}
