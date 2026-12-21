import { isDeepStrictEqual } from "node:util";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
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

type PersonaSectionCache = { agent?: string; subagent?: string };
const personaSections = new WeakMap<Persona, PersonaSectionCache>();

function personaSection(persona: Persona, subagent: boolean): string {
  let cached = personaSections.get(persona);
  if (!cached) {
    cached = {};
    personaSections.set(persona, cached);
  }
  const key = subagent ? "subagent" : "agent";
  const existing = cached[key];
  if (existing !== undefined) return existing;
  const section = personaPromptSection(persona, subagent ? SUBAGENT_NOTE : undefined);
  cached[key] = section;
  return section;
}

/** Single prompt-assembly pipeline; stages run in order: persona section/tools, profile filter, selected/active tool reconciliation. */
export function assemblePromptInputs(pi: ExtensionAPI, options: BuildSystemPromptOptions, stages: PromptStages = {}) {
  const inputs = options as PromptOptionsInput;
  inputs.sections ??= {};
  const { persona, profile } = stages;
  let personaTools: string[] | undefined;
  if (persona) {
    const activePersona = persona.persona;
    personaTools = activePersona ? personaToolSelection(activePersona, persona.subagent) : undefined;
    const agent = activePersona ? personaSection(activePersona, Boolean(persona.subagent)) : undefined;
    if (agent === undefined) delete inputs.sections[PERSONA_SECTION];
    else inputs.sections[PERSONA_SECTION] = agent;
  }
  const desired = personaTools ?? [...(inputs.selectedTools ?? [])];
  const disabled = new Set(profile?.disabledTools ?? []);
  const effective = disabled.size ? desired.filter((name) => !disabled.has(name)) : [...desired];
  inputs.selectedTools = [...desired];
  if (persona) {
    const delegate = effective.includes("delegate") && !inputs.hiddenTools?.includes("delegate");
    const available = !persona.subagent && persona.available?.length && delegate
      ? persona.available.map((c) => `${c.name}${c.description ? `: ${c.description}` : ""}`).join("\n")
      : undefined;
    if (available === undefined) delete inputs.sections[SUBAGENTS_SECTION];
    else inputs.sections[SUBAGENTS_SECTION] = available;
  }
  const activeToolList = pi.getActiveTools();
  const activeTools = sameTools(desired, activeToolList) ? undefined : [...desired];
  return {
    options: inputs as PromptInputs,
    activeTools,
    selectedTools: effective,
  };
}

export type AssemblyResult = ReturnType<typeof assemblePromptInputs>;

/** The only place active tools are pushed to the host. */
function applyActiveTools(pi: ExtensionAPI, tools: readonly string[] | undefined, knownChanged = false): void {
  if (tools !== undefined && (knownChanged || !sameTools(pi.getActiveTools(), tools))) pi.setActiveTools([...tools]);
}

function retainUpstream(current: unknown, base: unknown, incoming: unknown): unknown {
  if (current === incoming || base === incoming) return current;
  if (current === base) return incoming;
  if (!isRecord(current) || !isRecord(base) || !isRecord(incoming)) {
    if (isDeepStrictEqual(base, incoming)) return current;
    if (isDeepStrictEqual(current, base)) return incoming;
    return current;
  }
  let result: Record<string, unknown> | undefined;
  for (const key of new Set([...Object.keys(base), ...Object.keys(incoming)])) {
    const previous = current[key];
    const value = retainUpstream(previous, base[key], incoming[key]);
    if (value === previous) continue;
    result ??= { ...current };
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result ?? current;
}

export interface ProfileFinalizeRequest {
  options: PromptInputs;
  externalForce?: string;
  ctx: ExtensionContext;
  messages: ContextWithSystemEvent["messages"];
}

export type ProfileFinalizeResult = { forcePrompt?: string; disabledTools?: readonly string[] };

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

interface RunState {
  options: PromptInputs;
  base: PromptInputs;
  inputs: PromptInputs;
  upstreamForce?: string;
  ownPrompt?: string;
  disabledTools: readonly string[];
  disabledSet: ReadonlySet<string>;
}

interface PipelineState {
  beforeInstalled: boolean;
  contextInstalled: boolean;
  toolInstalled: boolean;
  personaProvider?: () => PersonaPromptInput | undefined;
  profileAdapter?: ProfileAdapter;
  run?: RunState;
}

const PIPELINE_CHANNEL = "golden-ratio:prompt-pipeline";
// One shared state per event bus (runtime), cached per ExtensionAPI wrapper so repeats do not re-probe; wrappers are per extension, so the bus is the only runtime-wide identity.
const pipelineStates = new WeakMap<object, PipelineState>();

function stateFor(pi: ExtensionAPI): PipelineState {
  const key = pi.events as object;
  if (pipelineStates.has(key)) return pipelineStates.get(key)!;
  const probe: { state?: PipelineState } = {};
  pi.events.emit(PIPELINE_CHANNEL, probe);
  const state = probe.state ?? { beforeInstalled: false, contextInstalled: false, toolInstalled: false };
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

function cloneOptions(options: BuildSystemPromptOptions): PromptInputs {
  const copy: PromptOptionsInput = { ...options, sections: { ...(options.sections ?? {}) } };
  if (options.selectedTools) copy.selectedTools = [...options.selectedTools];
  if (options.hiddenTools) copy.hiddenTools = [...options.hiddenTools];
  if (options.promptGuidelines) copy.promptGuidelines = [...options.promptGuidelines];
  if (options.toolSnippets) copy.toolSnippets = { ...options.toolSnippets };
  if (options.toolGuidelines) {
    copy.toolGuidelines = Object.fromEntries(Object.entries(options.toolGuidelines).map(([name, guidelines]) => [name, [...guidelines]]));
  }
  if (options.contextFiles) copy.contextFiles = options.contextFiles.map((file) => ({ ...file }));
  if (options.skills) copy.skills = [...options.skills];
  delete copy.forceSystemPrompt;
  const record = copy as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return copy as PromptInputs;
}

function captureBaseline(adapter: ProfileAdapter | undefined, options: BuildSystemPromptOptions): PromptInputs {
  const source = adapter?.baseOptions?.();
  return cloneOptions(source ?? options);
}

function installBeforeAgentStart(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions as PromptOptionsInput;
    options.sections ??= {};
    const baseline = captureBaseline(state.profileAdapter, options);
    const upstreamForce = options.forceSystemPrompt;
    function finish(profile: ProfilePromptInput | undefined): void {
      const disabledTools = [...(profile?.disabledTools ?? [])];
      const run: RunState = {
        options: options as PromptInputs,
        base: baseline,
        inputs: options as PromptInputs,
        upstreamForce,
        disabledTools,
        disabledSet: new Set(disabledTools),
      };
      state.run = run;
      applyActiveTools(pi, assemblePromptInputs(pi, options, {
        persona: state.personaProvider?.(),
        profile,
      }).activeTools, true);
      run.inputs = cloneOptions(options);
    }
    return state.profileAdapter ? Promise.resolve(state.profileAdapter.load(ctx)).then(finish) : void finish(undefined);
  }));
}

interface SystemLike {
  role: "system";
  toolsAdded?: Array<{ name: string }>;
  toolsRemoved?: Array<{ name: string }>;
}

function maskMessages(messages: ContextWithSystemEvent["messages"], disabled: ReadonlySet<string>): ContextWithSystemEvent["messages"] {
  if (disabled.size === 0) return messages;
  let masked: ContextWithSystemEvent["messages"] | undefined;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message || message.role !== "system") continue;
    const system = message as unknown as SystemLike;
    if (!system.toolsAdded?.length && !system.toolsRemoved?.length) continue;
    const added = system.toolsAdded?.filter((tool) => !disabled.has(tool.name));
    const removed = system.toolsRemoved?.filter((tool) => !disabled.has(tool.name));
    if ((added?.length ?? 0) === (system.toolsAdded?.length ?? 0) && (removed?.length ?? 0) === (system.toolsRemoved?.length ?? 0)) continue;
    masked ??= messages.slice();
    const rest: Record<string, unknown> = { ...system };
    delete rest.toolsAdded;
    delete rest.toolsRemoved;
    masked[index] = {
      ...rest,
      ...(added?.length ? { toolsAdded: added } : {}),
      ...(removed?.length ? { toolsRemoved: removed } : {}),
    } as unknown as ContextWithSystemEvent["messages"][number];
  }
  return masked ?? messages;
}

function forcePromptMessages(messages: ContextWithSystemEvent["messages"], prompt: string): ContextWithSystemEvent["messages"] {
  const current = getCurrentSystemMessage(messages);
  const head = {
    role: "system" as const,
    content: prompt,
    ...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
    timestamp: current?.timestamp ?? Date.now(),
  };
  return [head, ...messages.filter((message) => message.role !== "system")];
}

function installContextWithSystem(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("context_with_system", async (event, ctx) => {
    const { run, profileAdapter: adapter } = state;
    if (!run || !adapter) return;
    const options = run.options;
    const currentForce = options.forceSystemPrompt;
    if (currentForce !== undefined && currentForce !== run.ownPrompt) run.upstreamForce = currentForce;
    const upstreamForce = run.upstreamForce;
    let result: ProfileFinalizeResult | undefined;
    if (adapter.finalize) {
      result = await adapter.finalize({
        options,
        externalForce: upstreamForce,
        ctx,
        messages: event.messages,
      });
      if (!result) {
        run.inputs = cloneOptions(options);
        if (options.forceSystemPrompt !== undefined) delete options.forceSystemPrompt;
        if (upstreamForce !== undefined) return { messages: forcePromptMessages(event.messages, upstreamForce) };
        return;
      }
      delete options.forceSystemPrompt;
      run.ownPrompt = result.forcePrompt;
      if (result.disabledTools !== undefined) {
        run.disabledTools = result.disabledTools;
        run.disabledSet = new Set(result.disabledTools);
      }
      run.inputs = cloneOptions(options);
    } else {
      run.inputs = cloneOptions(options);
    }
    const masked = maskMessages(event.messages, run.disabledSet);
    const effectivePrompt = result?.forcePrompt ?? upstreamForce;
    if (effectivePrompt !== undefined) return { messages: forcePromptMessages(masked, effectivePrompt) };
    return masked === event.messages ? undefined : { messages: masked };
  }));
}

function installToolGuard(pi: ExtensionAPI, state: PipelineState): () => void {
  return trackDisposer(pi.on("tool_call", (event) => {
    if (!state.run?.disabledSet.has(event.toolName)) return;
    return { block: true, reason: `tool disabled by the active system prompt profile: ${event.toolName}` };
  }));
}

function previewFromState(pi: ExtensionAPI, state: PipelineState, base: BuildSystemPromptOptions, options: PromptPreviewOptions): PromptInputs {
  const hostForce = base.forceSystemPrompt;
  const hostBase = cloneOptions(base);
  const upstream = state.run;
  const retained = upstream
    ? retainUpstream(hostBase, upstream.base, upstream.inputs) as BuildSystemPromptOptions
    : hostBase;
  const input: BuildSystemPromptOptions = retained === hostBase ? hostBase : cloneOptions(retained);
  input.selectedTools = [...new Set([...(hostBase.selectedTools ?? []), ...pi.getActiveTools()])];
  const assembled = assemblePromptInputs(pi, input, {
    persona: state.personaProvider?.(),
    profile: options.profile,
  }).options as PromptOptionsInput;
  const structured = cloneOptions(assembled);
  const disabled = options.profile?.disabledTools ?? [];
  if (disabled.length) assembled.hiddenTools = [...new Set([...(assembled.hiddenTools ?? []), ...disabled])];
  if (upstream?.upstreamForce !== undefined && isDeepStrictEqual(structured, upstream.inputs)) {
    assembled.forceSystemPrompt = upstream.upstreamForce;
  } else if (hostForce !== undefined) {
    assembled.forceSystemPrompt = hostForce;
  } else {
    delete assembled.forceSystemPrompt;
  }
  return assembled as PromptInputs;
}

function makePipeline(pi: ExtensionAPI, state: PipelineState, disposers?: (() => void)[]): PromptPipeline {
  return {
    setPersona(provider) {
      state.personaProvider = provider;
    },
    setProfile(adapter) {
      state.profileAdapter = adapter;
      if (!state.contextInstalled) {
        state.contextInstalled = true;
        const off = installContextWithSystem(pi, state);
        disposers?.push(off);
      }
      if (!state.toolInstalled) {
        state.toolInstalled = true;
        const off = installToolGuard(pi, state);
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
        state.toolInstalled = false;
      }
      state.personaProvider = undefined;
      state.profileAdapter = undefined;
      state.run = undefined;
    },
  };
}

/** Create the pipeline owned by one composition root: fresh state, no event-bus discovery. */
export function createPromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state: PipelineState = { beforeInstalled: true, contextInstalled: false, toolInstalled: false };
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
