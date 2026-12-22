import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { subsystem as agentsSubsystem } from "./agents/index.ts";
import { createRuntime, sealRuntime, type PluginRuntime } from "./session-facts.ts";
import { subsystem as flexSubsystem } from "./flex/index.ts";
import { subsystem as piutifySubsystem } from "./piutify/index.ts";
import { subsystem as qolSubsystem } from "./qol/index.ts";
import { subsystem as settingsSubsystem } from "./settings/index.ts";
import { subsystem as systemPromptSubsystem } from "./system-prompt/index.ts";

/** A golden-ratio subsystem: its id and init entry point. */
export interface Subsystem {
  readonly id: string;
  readonly init: (runtime: PluginRuntime) => void;
}

/** Manifest order is declaration order: each subsystem initializes after the ones before it. */
export const SUBSYSTEMS: readonly Subsystem[] = [
  settingsSubsystem,
  agentsSubsystem,
  piutifySubsystem,
  qolSubsystem,
  flexSubsystem,
  systemPromptSubsystem,
];

/**
 * Composition root: construct shared runtime capabilities once and hand the same runtime to each subsystem in
 * manifest order; session-scoped resources are owned and released through runtime session events.
 */
export function initSubsystems(pi: ExtensionAPI): PluginRuntime {
  const runtime = createRuntime(pi);
  for (const subsystem of SUBSYSTEMS) subsystem.init(runtime);
  sealRuntime(runtime);
  return runtime;
}
