import { isDeepStrictEqual } from "node:util";
import type {
  BuildSystemPromptOptions, ContextWithSystemEvent, ExtensionAPI, ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sameTools, isRecord } from "./util.ts";
import { PERSONA_SECTION, SUBAGENTS_SECTION, SUBAGENT_NOTE, personaPromptSection, personaToolSelection } from "./agents/policy.ts";
import type { Persona } from "./agents/personas.ts";

export type PromptInputs = BuildSystemPromptOptions & { sections: Record<string, string> };

export interface PersonaPromptInput {
  persona?: Persona;
  /** Main-session personas available to subagents. */
  available?: Persona[];
  /** Child sessions block delegation and use the subagent instruction instead. */
  subagent?: boolean;
}

export interface ProfilePromptInput {
  disabledTools?: readonly string[];
}

export interface PromptStages {
  persona?: PersonaPromptInput;
  profile?: ProfilePromptInput;
}

export interface AssemblyResult {
  options: PromptInputs;
  /** Tool loadout the pipeline owns for the live session when assembly changes it. */
  activeTools?: string[];
  selectedTools: string[];
}

function ensureInputs(options: BuildSystemPromptOptions): PromptInputs {
  const inputs: BuildSystemPromptOptions & { sections?: Record<string, string> } = options;
  inputs.sections ??= {};
  return inputs as PromptInputs;
}

/**
 * The single prompt-assembly pipeline. Stages always run in this order:
 * 1. persona prompt section and persona tool selection
 * 2. system-prompt profile tool filter
 * 3. effective selected/active tool reconciliation
 */
export function assemblePromptInputs(pi: ExtensionAPI, options: BuildSystemPromptOptions, stages: PromptStages = {}): AssemblyResult {
  const inputs = ensureInputs(options);
  const { persona, profile } = stages;
  let personaTools: string[] | undefined;
  if (persona) {
    if (persona.persona) {
      inputs.sections[PERSONA_SECTION] = personaPromptSection(persona.persona, persona.subagent ? SUBAGENT_NOTE : undefined);
      personaTools = personaToolSelection(persona.persona, persona.subagent);
    } else {
      delete inputs.sections[PERSONA_SECTION];
    }
    const available = persona.available ?? [];
    if (!persona.subagent && available.length > 0 && (!persona.persona?.tools || persona.persona.tools.includes("delegate"))) {
      inputs.sections[SUBAGENTS_SECTION] = available
        .map((candidate) => `${candidate.name}${candidate.description ? `: ${candidate.description}` : ""}`)
        .join("\n");
    } else {
      delete inputs.sections[SUBAGENTS_SECTION];
    }
  }

  const desired = personaTools ?? [...(inputs.selectedTools ?? [])];
  const disabled = new Set(profile?.disabledTools ?? []);
  const effective = desired.filter((name) => !disabled.has(name));
  inputs.selectedTools = effective;
  let activeTools: string[] | undefined;
  if (sameTools(effective, desired) && !sameTools(effective, pi.getActiveTools())) {
    activeTools = [...effective];
  }
  return { options: inputs, activeTools, selectedTools: effective };
}

/** The only place active tools are pushed to the host. */
function applyActiveTools(pi: ExtensionAPI, tools: readonly string[] | undefined): void {
  if (!tools || sameTools(pi.getActiveTools(), tools)) return;
  pi.setActiveTools([...tools]);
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

interface UpstreamState {
  base?: BuildSystemPromptOptions;
  inputs: BuildSystemPromptOptions;
}

interface RunState {
  options: PromptInputs;
  ownPrompt?: string;
  upstream: UpstreamState;
}

export interface ProfileFinalizeRequest {
  options: PromptInputs;
  externalForce?: string;
  ctx: ExtensionContext;
  messages: ContextWithSystemEvent["messages"];
}

export interface ProfileFinalizeResult {
  /** Prompt the host forced-prompt projection must run for this request. */
  forcePrompt?: string;
}

export interface ProfileAdapter {
  /** Load the profile inputs that participate in this request's assembly. */
  load(ctx?: ExtensionContext): ProfilePromptInput | undefined | Promise<ProfilePromptInput | undefined>;
  /** Host base options used by preview upstream retention, when available. */
  baseOptions?(): BuildSystemPromptOptions | undefined;
  /** Compose the finalized request prompt after every before_agent_start handler ran. */
  finalize?(request: ProfileFinalizeRequest): Promise<ProfileFinalizeResult | undefined>;
}

export interface PromptPreviewOptions {
  profile?: ProfilePromptInput;
}

export interface PromptPipeline {
  setPersona(provider: () => PersonaPromptInput | undefined): void;
  setProfile(adapter: ProfileAdapter): void;
  setActiveTools(tools: readonly string[] | undefined): void;
  reset(): void;
  /** Build an isolated preview/editor view from this pipeline's stages. */
  preview(base: BuildSystemPromptOptions, options?: PromptPreviewOptions): PromptInputs;
  /** Release request hooks owned by this pipeline. */
  dispose(): void;
}

interface PipelineState {
  beforeInstalled: boolean;
  contextInstalled: boolean;
  personaProvider?: () => PersonaPromptInput | undefined;
  profileAdapter?: ProfileAdapter;
  run?: RunState;
}

const PIPELINE_CHANNEL = "golden-ratio:prompt-pipeline";

interface PipelineProbe {
  state?: PipelineState;
}

// One shared state per event bus (runtime), cached per ExtensionAPI wrapper so repeated
// lookups do not re-probe. ExtensionAPI wrappers are per extension, so the shared bus is
// the only runtime-level identity available to all extensions in the same runtime.
const pipelineStates = new WeakMap<object, PipelineState>();

function stateFor(pi: ExtensionAPI): PipelineState {
  const key = pi.events as object;
  const cached = pipelineStates.get(key);
  if (cached) return cached;
  const probe: PipelineProbe = {};
  pi.events.emit(PIPELINE_CHANNEL, probe);
  let state = probe.state;
  if (!state) {
    state = { beforeInstalled: false, contextInstalled: false };
    // Only the first extension on a bus answers later wrappers' probes; the host runtime
    // drops this subscription when the extension runtime is replaced or reloaded.
    pi.events.on(PIPELINE_CHANNEL, (message) => {
      const request = message as PipelineProbe;
      if (!request.state) request.state = state;
    });
  }
  pipelineStates.set(key, state);
  return state;
}

function trackDisposer(off: unknown): () => void {
  return typeof off === "function" ? off as () => void : () => {};
}

function installBeforeAgentStart(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("before_agent_start", (event, ctx) => {
    const options = ensureInputs(event.systemPromptOptions);
    const finish = (profile: ProfilePromptInput | undefined): void => {
      const persona = state.personaProvider?.();
      const base = state.profileAdapter?.baseOptions?.();
      const run: RunState = {
        options,
        upstream: { base: base ? structuredClone(base) : undefined, inputs: structuredClone(options) },
      };
      state.run = run;
      const assembled = assemblePromptInputs(pi, options, { persona, profile });
      applyActiveTools(pi, assembled.activeTools);
      run.upstream.inputs = structuredClone(options);
    };
    const adapter = state.profileAdapter;
    if (!adapter) {
      finish(undefined);
      return;
    }
    return Promise.resolve(adapter.load(ctx)).then(finish);
  }));
}

function installContextWithSystem(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("context_with_system", async (event, ctx) => {
    const run = state.run;
    const adapter = state.profileAdapter;
    if (!run || !adapter?.finalize) return;
    const options = run.options;
    // Our own force from an earlier turn in the same run is not an upstream override.
    const externalForce = options.forceSystemPrompt === run.ownPrompt ? undefined : options.forceSystemPrompt;
    const result = await adapter.finalize({ options, externalForce, ctx, messages: event.messages });
    if (!result) return;
    const base = adapter.baseOptions?.();
    run.upstream = { base: base ? structuredClone(base) : run.upstream.base, inputs: structuredClone(options) };
    if (result.forcePrompt !== undefined) {
      run.ownPrompt = result.forcePrompt;
      // The host's forced-prompt projection runs after context handlers and reads this live run-options object.
      options.forceSystemPrompt = result.forcePrompt;
    } else {
      run.ownPrompt = undefined;
    }
  }));
}

function previewFromState(pi: ExtensionAPI, state: PipelineState, base: BuildSystemPromptOptions, options: PromptPreviewOptions): PromptInputs {
  const hostBase = structuredClone(base);
  let retained: BuildSystemPromptOptions = hostBase;
  const upstream = state.run?.upstream;
  if (upstream) {
    upstream.base ??= structuredClone(hostBase);
    retained = retainUpstream(hostBase, upstream.base, upstream.inputs) as BuildSystemPromptOptions;
  }
  const selectedTools = [...new Set([...(hostBase.selectedTools ?? []), ...pi.getActiveTools()])];
  const target = { ...structuredClone(retained), selectedTools };
  const result = assemblePromptInputs(pi, target, {
    persona: state.personaProvider?.(),
    profile: options.profile,
  }).options;
  // an opaque override cannot be refreshed after its structured inputs change.
  if (upstream?.inputs.forceSystemPrompt !== undefined && !isDeepStrictEqual(result, upstream.inputs)) {
    result.forceSystemPrompt = hostBase.forceSystemPrompt;
  }
  return result;
}

function pipelineApi(
  pi: ExtensionAPI,
  state: PipelineState,
  onInstallContext: (off: () => void) => void,
): Omit<PromptPipeline, "dispose"> {
  return {
    setPersona(provider) { state.personaProvider = provider; },
    setProfile(adapter) {
      state.profileAdapter = adapter;
      if (adapter.finalize && !state.contextInstalled) {
        state.contextInstalled = true;
        onInstallContext(installContextWithSystem(pi, state));
      }
    },
    setActiveTools(tools) { applyActiveTools(pi, tools); },
    reset() { state.run = undefined; },
    preview(base, options = {}) { return previewFromState(pi, state, base, options); },
  };
}

/** Create the pipeline owned by one composition root: fresh state, no event-bus discovery. */
export function createPromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state: PipelineState = { beforeInstalled: true, contextInstalled: false };
  const disposers: (() => void)[] = [];
  disposers.push(installBeforeAgentStart(pi, state));
  const api = pipelineApi(pi, state, (off) => { disposers.push(off); });
  return {
    ...api,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose();
      state.beforeInstalled = false;
      state.contextInstalled = false;
      state.personaProvider = undefined;
      state.profileAdapter = undefined;
      state.run = undefined;
    },
  };
}

/**
 * Join a pipeline discovered through the shared event bus. This remains for independently
 * loaded extensions (such as child-agent composition) that share a runtime but not a
 * composition root; the bundle itself passes its explicit pipeline into each subsystem.
 * The first consumer installs the request assembly hook; the profile owner installs the
 * finalization hook once.
 */
export function usePromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state = stateFor(pi);
  if (!state.beforeInstalled) {
    state.beforeInstalled = true;
    installBeforeAgentStart(pi, state);
  }
  const api = pipelineApi(pi, state, () => {});
  return {
    ...api,
    dispose() {
      state.personaProvider = undefined;
      state.profileAdapter = undefined;
      state.run = undefined;
    },
  };
}

/** Build an isolated preview/editor view from the discovered pipeline's stages. */
export function collectPromptInputs(pi: ExtensionAPI, base: BuildSystemPromptOptions, options: PromptPreviewOptions = {}): PromptInputs {
  return previewFromState(pi, stateFor(pi), base, options);
}
