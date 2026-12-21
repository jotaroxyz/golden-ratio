import { isDeepStrictEqual } from "node:util";
import type { BuildSystemPromptOptions, ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameTools, isRecord } from "./util.ts";
import { PERSONA_SECTION, SUBAGENTS_SECTION, SUBAGENT_NOTE, personaPromptSection, personaToolSelection } from "./agents/policy.ts";
import type { Persona } from "./agents/personas.ts";

export type PromptInputs = BuildSystemPromptOptions & { sections: Record<string, string> };

type PromptOptionsInput = BuildSystemPromptOptions & { sections?: Record<string, string> };

/** Main-session personas available to subagents. Child sessions block delegation and use the subagent instruction instead. */
export interface PersonaPromptInput {
  persona?: Persona;
  available?: Persona[];
  subagent?: boolean;
}

export interface ProfilePromptInput {
  disabledTools?: readonly string[];
}

export interface PromptStages {
  persona?: PersonaPromptInput;
  profile?: ProfilePromptInput;
}

/** Single prompt-assembly pipeline; stages run in order: persona section/tools, profile filter, selected/active tool reconciliation. */
export function assemblePromptInputs(pi: ExtensionAPI, options: BuildSystemPromptOptions, stages: PromptStages = {}) {
  const inputs = options as PromptOptionsInput;
  inputs.sections ??= {};
  const { persona, profile } = stages;
  let personaTools: string[] | undefined;
  if (persona) {
    const active = persona.persona;
    personaTools = active ? personaToolSelection(active, persona.subagent) : undefined;
    const agent = active ? personaPromptSection(active, persona.subagent ? SUBAGENT_NOTE : undefined) : undefined;
    if (agent === undefined) delete inputs.sections[PERSONA_SECTION];
    else inputs.sections[PERSONA_SECTION] = agent;
    const available = !persona.subagent && persona.available?.length && (!active?.tools || active.tools.includes("delegate"))
      ? persona.available.map((c) => `${c.name}${c.description ? `: ${c.description}` : ""}`).join("\n")
      : undefined;
    if (available === undefined) delete inputs.sections[SUBAGENTS_SECTION];
    else inputs.sections[SUBAGENTS_SECTION] = available;
  }
  const desired = personaTools ?? [...(inputs.selectedTools ?? [])];
  const effective = desired.filter((name) => !profile?.disabledTools?.includes(name));
  inputs.selectedTools = effective;
  return {
    options: inputs as PromptInputs,
    activeTools: sameTools(effective, desired) && !sameTools(effective, pi.getActiveTools()) ? [...effective] : undefined,
    selectedTools: effective,
  };
}

export type AssemblyResult = ReturnType<typeof assemblePromptInputs>;

/** The only place active tools are pushed to the host. */
function applyActiveTools(pi: ExtensionAPI, tools: readonly string[] | undefined): void {
  if (tools && !sameTools(pi.getActiveTools(), tools)) pi.setActiveTools([...tools]);
}

function retainUpstream(current: unknown, base: unknown, incoming: unknown): unknown {
  if (isDeepStrictEqual(base, incoming)) return current;
  if (isDeepStrictEqual(current, base)) return incoming;
  if (!isRecord(current) || !isRecord(base) || !isRecord(incoming)) return current;
  const result = { ...current };
  for (const key of new Set([...Object.keys(base), ...Object.keys(incoming)])) {
    const value = retainUpstream(current[key], base[key], incoming[key]);
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

export interface ProfileFinalizeRequest {
  options: PromptInputs;
  externalForce?: string;
  ctx: ExtensionContext;
  messages: ContextWithSystemEvent["messages"];
}

export type ProfileFinalizeResult = { forcePrompt?: string };

export interface ProfileAdapter {
  load(ctx?: ExtensionContext): ProfilePromptInput | undefined | Promise<ProfilePromptInput | undefined>; // load profile inputs for assembly
  baseOptions?(): BuildSystemPromptOptions | undefined; // host base options for preview upstream retention
  finalize?(request: ProfileFinalizeRequest): Promise<ProfileFinalizeResult | undefined>; // compose finalized prompt after every handler ran
}

export type PromptPreviewOptions = { profile?: ProfilePromptInput };

export interface PromptPipeline {
  setPersona(provider: () => PersonaPromptInput | undefined): void;
  setProfile(adapter: ProfileAdapter): void;
  setActiveTools(tools: readonly string[] | undefined): void;
  reset(): void;
  preview(base: BuildSystemPromptOptions, options?: PromptPreviewOptions): PromptInputs; // isolated preview/editor view
  dispose(): void; // release request hooks owned by this pipeline
}

interface PipelineState {
  beforeInstalled: boolean;
  contextInstalled: boolean;
  personaProvider?: () => PersonaPromptInput | undefined;
  profileAdapter?: ProfileAdapter;
  run?: {
    options: PromptInputs;
    ownPrompt?: string;
    base?: BuildSystemPromptOptions;
    inputs: BuildSystemPromptOptions;
  };
}

const PIPELINE_CHANNEL = "golden-ratio:prompt-pipeline";
// One shared state per event bus (runtime), cached per ExtensionAPI wrapper so repeats do not re-probe; wrappers are per extension, so the bus is the only runtime-wide identity.
const pipelineStates = new WeakMap<object, PipelineState>();

function stateFor(pi: ExtensionAPI): PipelineState {
  const key = pi.events as object;
  if (pipelineStates.has(key)) return pipelineStates.get(key)!;
  const probe: { state?: PipelineState } = {};
  pi.events.emit(PIPELINE_CHANNEL, probe);
  const state = probe.state ?? { beforeInstalled: false, contextInstalled: false };
  // Only the first extension on a bus answers later wrappers' probes; the host runtime drops this subscription on extension reload.
  if (!probe.state) {
    pi.events.on(PIPELINE_CHANNEL, (message) => {
      (message as { state?: PipelineState }).state ??= state;
    });
  }
  pipelineStates.set(key, state);
  return state;
}

const trackDisposer = (off: unknown): () => void => typeof off === "function" ? off as () => void : () => {};

function installBeforeAgentStart(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions as PromptOptionsInput;
    options.sections ??= {};
    function finish(profile: ProfilePromptInput | undefined): void {
      const base = state.profileAdapter?.baseOptions?.();
      state.run = {
        options: options as PromptInputs,
        base: base ? structuredClone(base) : undefined,
        inputs: structuredClone(options),
      };
      applyActiveTools(pi, assemblePromptInputs(pi, options, {
        persona: state.personaProvider?.(),
        profile,
      }).activeTools);
      state.run.inputs = structuredClone(options);
    }
    return state.profileAdapter ? Promise.resolve(state.profileAdapter.load(ctx)).then(finish) : void finish(undefined);
  }));
}

function installContextWithSystem(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("context_with_system", async (event, ctx) => {
    const { run, profileAdapter: adapter } = state;
    if (!run || !adapter?.finalize) return;
    // Our own force from an earlier turn in the same run is not an upstream override.
    const options = run.options;
    const externalForce = options.forceSystemPrompt === run.ownPrompt ? undefined : options.forceSystemPrompt;
    const result = await adapter.finalize({
      options,
      externalForce,
      ctx,
      messages: event.messages,
    });
    if (!result) return;
    const base = adapter.baseOptions?.();
    run.base = base ? structuredClone(base) : run.base;
    run.inputs = structuredClone(options);
    run.ownPrompt = result.forcePrompt;
    // The host's forced-prompt projection runs after context handlers and reads this live run-options object.
    if (result.forcePrompt !== undefined) options.forceSystemPrompt = result.forcePrompt;
  }));
}

function previewFromState(pi: ExtensionAPI, state: PipelineState, base: BuildSystemPromptOptions, options: PromptPreviewOptions): PromptInputs {
  const hostBase = structuredClone(base);
  const upstream = state.run;
  const retained = upstream
    ? retainUpstream(hostBase, upstream.base ??= structuredClone(hostBase), upstream.inputs) as BuildSystemPromptOptions
    : hostBase;
  const input: BuildSystemPromptOptions = {
    ...structuredClone(retained),
    selectedTools: [...new Set([...(hostBase.selectedTools ?? []), ...pi.getActiveTools()])],
  };
  const result = assemblePromptInputs(pi, input, {
    persona: state.personaProvider?.(),
    profile: options.profile,
  }).options;
  // an opaque override cannot be refreshed after its structured inputs change.
  if (upstream?.inputs.forceSystemPrompt !== undefined && !isDeepStrictEqual(result, upstream.inputs)) result.forceSystemPrompt = hostBase.forceSystemPrompt;
  return result;
}

function makePipeline(pi: ExtensionAPI, state: PipelineState, disposers?: (() => void)[]): PromptPipeline {
  return {
    setPersona(provider) {
      state.personaProvider = provider;
    },
    setProfile(adapter) {
      state.profileAdapter = adapter;
      if (adapter.finalize && !state.contextInstalled) {
        state.contextInstalled = true;
        const off = installContextWithSystem(pi, state);
        disposers?.push(off);
      }
    },
    setActiveTools(tools) {
      applyActiveTools(pi, tools);
    },
    reset() {
      state.run = undefined;
    },
    preview(base, options = {}) {
      return previewFromState(pi, state, base, options);
    },
    dispose() {
      for (const off of disposers?.splice(0).reverse() ?? []) off();
      if (disposers) {
        state.beforeInstalled = false;
        state.contextInstalled = false;
      }
      state.personaProvider = undefined;
      state.profileAdapter = undefined;
      state.run = undefined;
    },
  };
}

/** Create the pipeline owned by one composition root: fresh state, no event-bus discovery. */
export function createPromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state: PipelineState = { beforeInstalled: true, contextInstalled: false };
  return makePipeline(pi, state, [installBeforeAgentStart(pi, state)]);
}

/**
 * Join a pipeline discovered through the shared event bus for independently loaded extensions sharing a runtime
 * without a composition root: first consumer installs request assembly, profile owner finalizes once.
 */
export function usePromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state = stateFor(pi);
  if (!state.beforeInstalled) {
    state.beforeInstalled = true;
    installBeforeAgentStart(pi, state);
  }
  return makePipeline(pi, state);
}

/** Build an isolated preview/editor view from the discovered pipeline's stages. */
export function collectPromptInputs(pi: ExtensionAPI, base: BuildSystemPromptOptions, options: PromptPreviewOptions = {}): PromptInputs {
  return previewFromState(pi, stateFor(pi), base, options);
}
