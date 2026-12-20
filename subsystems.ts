import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { subsystem as agentsSubsystem } from "./agents/index.ts";
import { createRuntime, type PluginRuntime } from "./session-facts.ts";
import { subsystem as flexSubsystem } from "./flex/index.ts";
import { subsystem as piutifySubsystem } from "./piutify/index.ts";
import { subsystem as qolSubsystem } from "./qol/index.ts";
import { subsystem as settingsSubsystem } from "./settings/index.ts";
import { subsystem as systemPromptSubsystem } from "./system-prompt/index.ts";

/** A golden-ratio subsystem: its init entry point and declared ordering constraints. */
export interface Subsystem {
  readonly id: string;
  /** Subsystem ids that must be initialized before this one. */
  readonly dependencies: readonly string[];
  readonly init: (runtime: PluginRuntime) => void;
}

/**
 * Manifest order is declaration order. Dependencies are resolved first; otherwise this order
 * is preserved. Only declare dependencies with actual ordering requirements.
 */
export const SUBSYSTEMS: readonly Subsystem[] = [
  settingsSubsystem,
  agentsSubsystem,
  piutifySubsystem,
  qolSubsystem,
  flexSubsystem,
  systemPromptSubsystem,
];

/** Topologically resolve the manifest, failing on duplicate ids, missing dependencies, or cycles. */
export function resolveSubsystems(subsystems: readonly Subsystem[] = SUBSYSTEMS): Subsystem[] {
  const byId = new Map<string, Subsystem>();
  for (const subsystem of subsystems) {
    if (byId.has(subsystem.id)) throw new Error(`duplicate subsystem: ${subsystem.id}`);
    byId.set(subsystem.id, subsystem);
  }
  const resolved: Subsystem[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (subsystem: Subsystem, path: readonly string[]): void => {
    const status = state.get(subsystem.id);
    if (status === "done") return;
    if (status === "visiting") {
      const cycle = [...path.slice(path.indexOf(subsystem.id)), subsystem.id];
      throw new Error(`subsystem dependency cycle: ${cycle.join(" -> ")}`);
    }
    state.set(subsystem.id, "visiting");
    const nextPath = [...path, subsystem.id];
    for (const dependency of subsystem.dependencies) {
      const target = byId.get(dependency);
      if (!target) throw new Error(`subsystem ${subsystem.id} depends on unknown subsystem: ${dependency}`);
      visit(target, nextPath);
    }
    state.set(subsystem.id, "done");
    resolved.push(subsystem);
  };
  for (const subsystem of subsystems) visit(subsystem, []);
  return resolved;
}

/**
 * The bundle composition root. It constructs the shared runtime capabilities once and hands the
 * same explicit runtime to each subsystem in resolved manifest order. Subsystems never discover
 * shared capabilities through module state; session-scoped resources are owned and released by
 * each subsystem from that runtime's session events.
 */
export function initSubsystems(pi: ExtensionAPI, subsystems: readonly Subsystem[] = SUBSYSTEMS): PluginRuntime {
  const runtime = createRuntime(pi);
  for (const subsystem of resolveSubsystems(subsystems)) subsystem.init(runtime);
  return runtime;
}
