import { isDeepStrictEqual } from "node:util";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameTools, isRecord } from "./util.ts";
import { normalizeNewlines, normalizePromptInputs } from "./system-prompt/host.ts";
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
  /** Host selected tools before upstream handlers ran; distinguishes explicit option edits from live setActiveTools calls. */
  baselineTools?: readonly string[];
  /** Fallback requested loadout for re-composing a request/preview when no persona owns the tool selection. */
  selectedTools?: readonly string[];
}

const personaSections = new WeakMap<Persona, Map<string, string>>();

function personaSection(persona: Persona, subagent: boolean, effective: readonly string[]): string {
  let cached = personaSections.get(persona);
  if (!cached) {
    cached = new Map();
    personaSections.set(persona, cached);
  }
  const relevant = persona.tools === null ? "*" : effective.filter((name) => persona.tools?.includes(name)).join("\0");
  const key = `${subagent ? "subagent" : "agent"}\0${relevant}`;
  const existing = cached.get(key);
  if (existing !== undefined) return existing;
  const section = personaPromptSection(persona, subagent ? SUBAGENT_NOTE : undefined, effective);
  cached.set(key, section);
  return section;
}

/** Match the host loadout order: retained active tools keep their order, newly requested ones are appended. */
function canonicalTools(requested: readonly string[], active: readonly string[]): string[] {
  const wanted = new Set(requested);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of active) {
    if (!wanted.has(name) || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  for (const name of requested) {
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/** Single prompt-assembly pipeline; stages run in order: persona section/tools, profile filter, selected/active tool reconciliation. */
export function assemblePromptInputs(pi: ExtensionAPI, options: BuildSystemPromptOptions, stages: PromptStages = {}) {
  const inputs = normalizePromptInputs(options as PromptOptionsInput);
  inputs.sections ??= {};
  const { persona, profile } = stages;
  const live = pi.getActiveTools();
  let personaTools: string[] | undefined;
  if (persona?.persona) personaTools = personaToolSelection(persona.persona, persona.subagent);
  let requested: readonly string[];
  if (personaTools !== undefined) requested = personaTools;
  else if (stages.selectedTools !== undefined) requested = stages.selectedTools;
  else if (stages.baselineTools !== undefined && !sameTools(inputs.selectedTools ?? [], stages.baselineTools)) requested = inputs.selectedTools ?? live;
  else requested = live;
  const desired = canonicalTools(requested, live);
  const keepRequested = inputs.selectedTools !== undefined
    && personaTools === undefined
    && stages.selectedTools === undefined
    && (stages.baselineTools === undefined || sameTools(inputs.selectedTools, stages.baselineTools))
    && sameTools(desired, inputs.selectedTools);
  if (!keepRequested) inputs.selectedTools = [...desired];
  const disabled = new Set(profile?.disabledTools ?? []);
  const hidden = new Set(inputs.hiddenTools ?? []);
  const effective = desired.filter((name) => !disabled.has(name) && !hidden.has(name));
  if (persona) {
    const activePersona = persona.persona;
    const section = activePersona ? personaSection(activePersona, Boolean(persona.subagent), effective) : undefined;
    if (section === undefined) delete inputs.sections[PERSONA_SECTION];
    else inputs.sections[PERSONA_SECTION] = normalizeNewlines(section);
    const available = !persona.subagent && persona.available?.length && effective.includes("delegate")
      ? persona.available.map((c) => `${c.name}${c.description ? `: ${normalizeNewlines(c.description)}` : ""}`).join("\n")
      : undefined;
    if (available === undefined) delete inputs.sections[SUBAGENTS_SECTION];
    else inputs.sections[SUBAGENTS_SECTION] = normalizeNewlines(available);
  }
  const activeTools = sameTools(desired, live) ? undefined : [...desired];
  return {
    options: inputs as PromptInputs,
    activeTools,
    selectedTools: effective,
  };
}

export type AssemblyResult = ReturnType<typeof assemblePromptInputs>;

/** The only place active tools are pushed to the host. */
function applyActiveTools(pi: ExtensionAPI, tools: readonly string[] | undefined): void {
  if (tools === undefined) return;
  if (sameTools(pi.getActiveTools(), tools)) return;
  pi.setActiveTools([...tools]);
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
  /** Immutable profile input captured at run start. */
  profile?: ProfilePromptInput;
}

export type ProfileFinalizeResult = { forcePrompt?: string; disabledTools?: readonly string[] };

export interface ProfileAdapter {
  load(ctx?: ExtensionContext): ProfilePromptInput | undefined | Promise<ProfilePromptInput | undefined>; // load profile inputs for assembly
  baseOptions?(ctx?: ExtensionContext): BuildSystemPromptOptions | undefined; // host base options for preview upstream retention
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
  upstream: PromptInputs;
  upstreamForce?: string;
  ownPrompt?: string;
  persona?: PersonaPromptInput;
  profile?: ProfilePromptInput;
  adapter?: ProfileAdapter;
  disabledTools: readonly string[];
  disabledSet: ReadonlySet<string>;
  baselineTools: readonly string[];
  preAssemblyTools: readonly string[];
  appliedTools: readonly string[];
  generation: number;
}

interface PipelineState {
  beforeInstalled: boolean;
  contextInstalled: boolean;
  toolInstalled: boolean;
  persona?: { owner: object; provider: () => PersonaPromptInput | undefined };
  profile?: { owner: object; adapter: ProfileAdapter };
  run?: RunState;
  runGeneration: number;
  knownTools?: string[];
  pendingBase?: PromptInputs;
  disposers: (() => void)[];
  consumers: number;
  channelOff?: () => void;
}

const PIPELINE_CHANNEL = "golden-ratio:prompt-pipeline";

function newState(): PipelineState {
  return { beforeInstalled: false, contextInstalled: false, toolInstalled: false, runGeneration: 0, disposers: [], consumers: 0 };
}

function discoverState(pi: ExtensionAPI): PipelineState | undefined {
  const probe: { state?: PipelineState } = {};
  pi.events.emit(PIPELINE_CHANNEL, probe);
  return probe.state;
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
  if (options.skills) copy.skills = options.skills.map((skill) => ({ ...skill }));
  delete copy.forceSystemPrompt;
  const record = copy as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return normalizePromptInputs(copy as PromptInputs);
}

function observeActiveTools(pi: ExtensionAPI): string[] | undefined {
  try {
    return [...pi.getActiveTools()];
  } catch {
    return undefined;
  }
}

function hostBaseOptions(ctx: ExtensionContext | undefined): BuildSystemPromptOptions | undefined {
  if (!ctx) return undefined;
  const get = (ctx as unknown as { getSystemPromptOptions?: () => BuildSystemPromptOptions }).getSystemPromptOptions;
  return typeof get === "function" ? get.call(ctx) : undefined;
}

function resolveBaselineTools(
  hostTools: readonly string[] | undefined,
  eventTools: readonly string[] | undefined,
  liveTools: readonly string[],
  knownTools: readonly string[] | undefined,
): string[] {
  const event = [...(eventTools ?? liveTools)];
  const live = [...liveTools];
  // When event and live agree, no handler diverged the two views; adopt the observed loadout even
  // if knownTools is stale from an earlier run.
  if (sameTools(event, live)) return event;
  if (knownTools !== undefined) return [...knownTools];
  if (hostTools !== undefined) return [...hostTools];
  return event;
}

/** Strip pipeline-owned snapshot fields so preview only replays upstream deltas. */
function upstreamSnapshot(base: PromptInputs, options: BuildSystemPromptOptions, selectedTools: readonly string[]): PromptInputs {
  const snapshot = cloneOptions(options);
  snapshot.selectedTools = [...selectedTools];
  const baseSections = base.sections;
  for (const key of [PERSONA_SECTION, SUBAGENTS_SECTION]) {
    if (Object.hasOwn(baseSections, key)) snapshot.sections[key] = baseSections[key]!;
    else delete snapshot.sections[key];
  }
  return snapshot;
}

function clonePersona(input: PersonaPromptInput | undefined): PersonaPromptInput | undefined {
  return input ? { ...input, ...(input.available ? { available: [...input.available] } : {}) } : undefined;
}

function installBeforeAgentStart(pi: ExtensionAPI, state: PipelineState): () => void {
  const offBefore = trackDisposer(pi.on("before_agent_start", (event, ctx) => {
    state.run = undefined;
    const generation = ++state.runGeneration;
    const options = event.systemPromptOptions as PromptOptionsInput;
    options.sections ??= {};
    const adapter = state.profile?.adapter;
    const pendingBase = state.pendingBase;
    state.pendingBase = undefined;
    const hostSource = adapter?.baseOptions?.(ctx) ?? hostBaseOptions(ctx);
    const eventTools = [...(options.selectedTools ?? pi.getActiveTools())];
    const liveTools = [...pi.getActiveTools()];
    const baselineTools = resolveBaselineTools(hostSource?.selectedTools, eventTools, liveTools, state.knownTools);
    const baseSource = pendingBase && sameTools(pendingBase.selectedTools ?? [], baselineTools) ? pendingBase : hostSource;
    const baseline = cloneOptions(baseSource ?? options);
    if (baseline.selectedTools === undefined) baseline.selectedTools = [...baselineTools];
    state.knownTools = [...baselineTools];
    const preAssemblyTools = [...(options.selectedTools ?? liveTools)];
    function finish(profile: ProfilePromptInput | undefined): void {
      if (state.runGeneration !== generation || state.profile?.adapter !== adapter) return;
      const disabledTools = [...(profile?.disabledTools ?? [])];
      const persona = clonePersona(state.persona?.provider());
      const assembled = assemblePromptInputs(pi, options, { persona, profile, baselineTools });
      const upstream = upstreamSnapshot(
        baseline,
        options,
        sameTools(preAssemblyTools, baselineTools) ? baselineTools : preAssemblyTools,
      );
      const upstreamForce = options.forceSystemPrompt;
      const appliedTools = [...(assembled.options.selectedTools ?? [])];
      applyActiveTools(pi, assembled.activeTools);
      state.knownTools = [...pi.getActiveTools()];
      state.run = {
        options: options as PromptInputs,
        base: baseline,
        upstream,
        upstreamForce,
        persona,
        profile,
        adapter,
        disabledTools,
        disabledSet: new Set(disabledTools),
        baselineTools,
        preAssemblyTools,
        appliedTools,
        generation,
      };
    }
    return adapter ? Promise.resolve(adapter.load(ctx)).then(finish) : void finish(undefined);
  }));
  const offInput = trackDisposer(pi.on("input", (_event, ctx) => {
    state.knownTools = [...pi.getActiveTools()];
    const adapter = state.profile?.adapter;
    const source = adapter?.baseOptions?.(ctx) ?? hostBaseOptions(ctx);
    state.pendingBase = source ? cloneOptions(source) : undefined;
  }));
  return () => {
    offBefore();
    offInput();
  };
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
    const run = state.run;
    const adapter = run?.adapter;
    if (!run || !adapter) return;
    state.knownTools = [...pi.getActiveTools()];
    const liveOptions = run.options;
    const currentForce = liveOptions.forceSystemPrompt;
    const normalizedForce = currentForce === undefined ? undefined : normalizeNewlines(currentForce);
    if (normalizedForce !== undefined && normalizedForce !== run.ownPrompt) run.upstreamForce = normalizedForce;
    const currentTools = [...(liveOptions.selectedTools ?? pi.getActiveTools())];
    const lateEdit = !sameTools(currentTools, run.appliedTools);
    const upstreamTools = lateEdit
      ? currentTools
      : !sameTools(run.preAssemblyTools, run.baselineTools)
        ? run.preAssemblyTools
        : [...run.baselineTools];
    run.upstream = upstreamSnapshot(run.base, liveOptions, upstreamTools);
    const upstreamForce = run.upstreamForce;
    delete liveOptions.forceSystemPrompt;
    let result: ProfileFinalizeResult | undefined;
    if (adapter.finalize) {
      const options = cloneOptions(liveOptions);
      assemblePromptInputs(pi, options, {
        persona: run.persona,
        profile: run.profile,
        selectedTools: lateEdit ? currentTools : pi.getActiveTools(),
      });
      result = await adapter.finalize({
        options,
        externalForce: upstreamForce,
        ctx,
        messages: event.messages,
        profile: run.profile,
      });
      if (!result) {
        if (upstreamForce !== undefined) return { messages: forcePromptMessages(event.messages, upstreamForce) };
        return;
      }
      run.ownPrompt = result.forcePrompt;
      if (result.disabledTools !== undefined) {
        run.disabledTools = [...result.disabledTools];
        run.disabledSet = new Set(result.disabledTools);
      }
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

function sameBaseline(left: BuildSystemPromptOptions, right: BuildSystemPromptOptions): boolean {
  const normalize = (options: BuildSystemPromptOptions) => ({
    ...options,
    selectedTools: [...(options.selectedTools ?? [])].sort(),
    hiddenTools: [...(options.hiddenTools ?? [])].sort(),
  });
  return isDeepStrictEqual(normalize(left), normalize(right));
}

function previewFromState(pi: ExtensionAPI, state: PipelineState | undefined, base: BuildSystemPromptOptions, options: PromptPreviewOptions): PromptInputs {
  const hostForce = base.forceSystemPrompt === undefined ? undefined : normalizeNewlines(base.forceSystemPrompt);
  const hostBase = cloneOptions(base);
  const upstream = state?.run;
  const retained = upstream
    ? retainUpstream(hostBase, upstream.base, upstream.upstream) as BuildSystemPromptOptions
    : hostBase;
  // assemblePromptInputs mutates its input; keep hostBase pristine for the baseline comparison below.
  const input: BuildSystemPromptOptions = cloneOptions(retained);
  const liveTools = [...pi.getActiveTools()];
  const baselineTools = upstream?.baselineTools ?? hostBase.selectedTools;
  const requestTools = upstream ? [...(upstream.options.selectedTools ?? liveTools)] : undefined;
  const requestEdited = upstream !== undefined && requestTools !== undefined && !sameTools(requestTools, upstream.appliedTools);
  const retainedTools = [...(retained.selectedTools ?? liveTools)];
  const selectedTools = requestEdited ? requestTools : retainedTools;
  const hasRetainedEdit = upstream !== undefined && baselineTools !== undefined && !sameTools(selectedTools, baselineTools);
  input.selectedTools = hasRetainedEdit ? selectedTools : liveTools;
  const assembled = assemblePromptInputs(pi, input, {
    persona: state?.persona?.provider(),
    profile: options.profile,
    baselineTools,
  }).options as PromptOptionsInput;
  const disabled = options.profile?.disabledTools ?? [];
  if (disabled.length) assembled.hiddenTools = [...new Set([...(assembled.hiddenTools ?? []), ...disabled])];
  if (upstream?.upstreamForce !== undefined && sameBaseline(hostBase, upstream.base)) {
    assembled.forceSystemPrompt = upstream.upstreamForce;
  } else if (hostForce !== undefined) {
    assembled.forceSystemPrompt = hostForce;
  } else {
    delete assembled.forceSystemPrompt;
  }
  return assembled as PromptInputs;
}

function makePipeline(pi: ExtensionAPI, state: PipelineState): PromptPipeline {
  const owner = {};
  let disposed = false;
  state.consumers++;
  state.knownTools ??= observeActiveTools(pi);
  return {
    setPersona(provider) {
      state.persona = { owner, provider };
    },
    setProfile(adapter) {
      state.profile = { owner, adapter };
      if (!state.contextInstalled) {
        state.contextInstalled = true;
        state.disposers.push(installContextWithSystem(pi, state));
      }
      if (!state.toolInstalled) {
        state.toolInstalled = true;
        state.disposers.push(installToolGuard(pi, state));
      }
    },
    setActiveTools(tools) {
      applyActiveTools(pi, tools);
      if (tools !== undefined) state.knownTools = [...pi.getActiveTools()];
    },
    reset() {
      state.run = undefined;
    },
    preview(base, options = {}) {
      return previewFromState(pi, state, base, options);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      let cleared = false;
      if (state.persona?.owner === owner) {
        state.persona = undefined;
        cleared = true;
      }
      if (state.profile?.owner === owner) {
        state.profile = undefined;
        cleared = true;
      }
      if (cleared) state.run = undefined;
      state.consumers = Math.max(0, state.consumers - 1);
      if (state.consumers > 0) return;
      for (const off of state.disposers.splice(0).reverse()) off();
      state.beforeInstalled = false;
      state.contextInstalled = false;
      state.toolInstalled = false;
      state.persona = undefined;
      state.profile = undefined;
      state.run = undefined;
      state.pendingBase = undefined;
      state.knownTools = undefined;
      state.channelOff?.();
      state.channelOff = undefined;
    },
  };
}

/** Create the pipeline owned by one composition root: fresh state, no event-bus discovery. */
export function createPromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state = newState();
  state.beforeInstalled = true;
  state.disposers.push(installBeforeAgentStart(pi, state));
  return makePipeline(pi, state);
}

/**
 * Join a pipeline discovered through the shared event bus for independently loaded extensions sharing a runtime
 * without a composition root: first consumer installs request assembly, profile owner finalizes once.
 */
export function usePromptPipeline(pi: ExtensionAPI): PromptPipeline {
  const state = discoverState(pi) ?? newState();
  if (state.channelOff === undefined) {
    const off = pi.events.on(PIPELINE_CHANNEL, (message) => {
      (message as { state?: PipelineState }).state ??= state;
    });
    state.channelOff = trackDisposer(off);
  }
  if (!state.beforeInstalled) {
    state.beforeInstalled = true;
    state.disposers.push(installBeforeAgentStart(pi, state));
  }
  return makePipeline(pi, state);
}

/** Build an isolated preview/editor view from the discovered pipeline's stages. */
export function collectPromptInputs(pi: ExtensionAPI, base: BuildSystemPromptOptions, options: PromptPreviewOptions = {}): PromptInputs {
  return previewFromState(pi, discoverState(pi), base, options);
}
