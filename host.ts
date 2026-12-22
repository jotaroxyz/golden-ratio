import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AssistantMessageComponent,
  CustomEditor,
  getPackageDir,
  InteractiveMode,
  ToolExecutionComponent,
  UserMessageComponent,
  type BuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Editor,
  ScrollView,
  Spacer,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
  type Component,
  type DefaultTextStyle,
  type Markdown,
  type MouseRegion,
  type StackEntry,
  type TUI,
} from "@earendil-works/pi-tui";

// Every private host detail piutify and qol depend on lives in this adapter.
export const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

export type LayoutNode = { type: string; gap?: number; entries?: readonly StackEntry[]; component?: Component };

export function describe(component: Component): LayoutNode | undefined {
  const read = (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE];
  return typeof read === "function" ? read.call(component) : undefined;
}

export const hasLayoutNode = (component: Component): boolean => LAYOUT_NODE in component;
export const layoutRoot = (tui: TUI): unknown => "layoutRoot" in tui ? tui.layoutRoot : undefined;
export function dockMode(tui: TUI): "regular" | "fullscreen" | undefined {
  const mode: unknown = tui.mode;
  return mode === "regular" || mode === "fullscreen" ? mode : undefined;
}
export const isStackRoot = (root: unknown): root is VStack => root instanceof VStack;
const unsupportedDock = () => new Error("piutify: unsupported native input dock layout");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const asStackEntry = (value: unknown): StackEntry | undefined =>
  isObject(value) && isObject(value.component) ? value as unknown as StackEntry : undefined;

function stackEntries(component: Component): StackEntry[] | undefined {
  const node = describe(component);
  if (node?.type !== "vstack" || node.gap !== 0 || !Array.isArray(node.entries)) return undefined;
  const entries = node.entries.map(asStackEntry);
  return entries.some((entry) => entry === undefined) ? undefined : entries as StackEntry[];
}

const isNativeSpacer = (component: Component | undefined): component is Spacer =>
  component instanceof Spacer && component.constructor === Spacer && component.render === Spacer.prototype.render;
export const hasLeadingSpacer = (container: Container, width: number): boolean =>
  isNativeSpacer(container.children[0]) && container.children[0].render(width).length === 1;

const hasInputMethods = (component: Component): boolean =>
  ["getText", "setText", "handleInput"].every((key) => typeof Reflect.get(component, key) === "function");
const subtreeHasInput = (component: Component): boolean =>
  hasInputMethods(component) || (component instanceof Container && component.children.some(subtreeHasInput));
const subtreeHasEditor = (component: Component): boolean =>
  component instanceof Editor || (component instanceof Container && component.children.some(subtreeHasEditor));

interface DockStructure {
  readonly document: Component;
  readonly entries: readonly StackEntry[];
  readonly rootEntries: readonly StackEntry[];
}

function dockStructure(tui: TUI, root: unknown): DockStructure | undefined {
  if (typeof root !== "object" || root === null) return undefined;
  const direct = new Set<Component>(tui.children);
  const seen = new Set<Component>();
  const pending: Component[] = [root as Component];
  while (pending.length > 0) {
    const candidate = pending.pop()!;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (candidate instanceof VStack) {
      const rootEntries = stackEntries(candidate);
      if (rootEntries && rootEntries.length === 2) {
        const [first, second] = rootEntries as [StackEntry, StackEntry];
        const transcript = first.component instanceof ScrollView ? first.component : second.component instanceof ScrollView ? second.component : undefined;
        const dock = first.component instanceof VStack ? first.component : second.component instanceof VStack ? second.component : undefined;
        if (transcript && dock) {
          const scroll = describe(transcript);
          if (scroll?.type === "scroll" && scroll.component && direct.has(scroll.component)) {
            const transcriptChild = scroll.component;
            const entries = stackEntries(dock);
            if (entries && entries.length >= 4
              && new Set(entries.map((entry) => entry.component)).size === entries.length
              && entries.every(({ component }) => direct.has(component) && component !== transcriptChild)) {
              return { document: transcriptChild, entries, rootEntries };
            }
          }
        }
      }
    }
    const entries = describe(candidate)?.entries;
    if (!Array.isArray(entries)) continue;
    const components = entries.map(asStackEntry)
      .filter((entry): entry is StackEntry => entry !== undefined)
      .map((entry) => entry.component);
    for (let index = components.length - 1; index >= 0; index--) pending.push(components[index]!);
  }
  return undefined;
}

function editorSlotIndex(children: readonly Component[]): number {
  const count = children.length;
  if (count >= 7) return 4;
  if (count === 6) {
    const before = children[3];
    return before instanceof Container && isNativeSpacer(before.children[0]) ? 4 : 3;
  }
  if (count === 5) return 3;
  return -1;
}

function selectEditorCandidate(
  tui: TUI,
  candidates: readonly Container[],
  structureFor: () => DockStructure | undefined,
): Container | undefined {
  const structure = structureFor();
  if (structure) {
    const matching = structure.entries.filter((entry) => entry.component instanceof Container && candidates.includes(entry.component));
    if (matching.length === 1) return matching[0]!.component as Container;
    const sized = matching.filter((entry) => (entry.minSize ?? 0) > 0);
    if (sized.length === 1) return sized[0]!.component as Container;
  }
  const slot = editorSlotIndex(tui.children);
  const at = slot >= 0 ? tui.children[slot] : undefined;
  return at instanceof Container && candidates.includes(at) ? at : undefined;
}

function findEditorChild(tui: TUI, structureFor: () => DockStructure | undefined): Container | undefined {
  const containers = tui.children.filter((child): child is Container => child instanceof Container);
  const native = containers.filter(subtreeHasEditor);
  if (native.length === 1) return native[0];
  if (native.length > 1) return selectEditorCandidate(tui, native, structureFor);
  const candidates = containers.filter((child) => !isNativeSpacer(child.children[0]) && subtreeHasInput(child));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) return selectEditorCandidate(tui, candidates, structureFor);
  const slot = editorSlotIndex(tui.children);
  const at = slot >= 0 ? tui.children[slot] : undefined;
  return at instanceof Container ? at : undefined;
}

interface DockLayout extends DockStructure {
  readonly editorEntry: StackEntry | undefined;
}

function layoutFrom(structure: DockStructure | undefined, editor: Container | undefined): DockLayout | undefined {
  if (!structure || !editor) return undefined;
  return { ...structure, editorEntry: structure.entries.find((entry) => entry.component === editor) };
}

/** The widget-above container keeps its identity even when the native child array is reordered. */
function findAboveContainer(children: readonly Container[], editor: Container, layout: DockLayout | undefined): Container | undefined {
  const entry = layout?.editorEntry;
  if (entry && entry.component === editor) {
    for (const { component } of layout.rootEntries) {
      if (!(component instanceof VStack)) continue;
      const stack = stackEntries(component);
      const index = stack?.indexOf(entry) ?? -1;
      if (index < 0) continue;
      const candidate = stack?.[index - 1]?.component;
      if (candidate instanceof Container) return candidate;
      break;
    }
  }
  const spaced = children.filter((child) => child !== editor && isNativeSpacer(child.children[0]));
  if (spaced.length === 1) return spaced[0];
  const predecessor = children[children.indexOf(editor) - 1];
  return predecessor instanceof Container ? predecessor : undefined;
}

interface HostDiscovery {
  readonly children: Container[];
  readonly above: Container;
  readonly editor: Container;
  readonly layout: DockLayout | undefined;
}

function discoverHost(tui: TUI): HostDiscovery | undefined {
  const children = tui.children.filter((child): child is Container => child instanceof Container);
  let loaded = false;
  let structure: DockStructure | undefined;
  const structureFor = (): DockStructure | undefined => {
    if (!loaded) {
      loaded = true;
      structure = dockStructure(tui, layoutRoot(tui));
    }
    return structure;
  };
  const editor = children.length === tui.children.length && new Set(children).size === children.length
    ? findEditorChild(tui, structureFor)
    : undefined;
  if (!editor) return undefined;
  const layout = layoutFrom(structureFor(), editor);
  const above = findAboveContainer(children, editor, layout);
  if (!above) return undefined;
  return { children, above, editor, layout };
}

export function dockHost(tui: TUI) {
  const found = discoverHost(tui);
  return found ? { children: found.children, above: found.above, editor: found.editor } : undefined;
}

export type DockHost = NonNullable<ReturnType<typeof dockHost>>;

/** Locate the native direct child that holds the active editor by identity, not child index. */
export const dockEditorEntry = (tui: TUI, root: unknown): StackEntry | undefined => {
  let loaded = false;
  let structureRoot: unknown;
  let structure: DockStructure | undefined;
  const structureFor = (candidateRoot: unknown): DockStructure | undefined => {
    if (!loaded || structureRoot !== candidateRoot) {
      loaded = true;
      structureRoot = candidateRoot;
      structure = dockStructure(tui, candidateRoot);
    }
    return structure;
  };
  const editor = findEditorChild(tui, () => structureFor(layoutRoot(tui)));
  return layoutFrom(structureFor(root), editor)?.editorEntry;
};

/** Structurally locate the editor and the transcript/pending containers conversation columns patch. */
export function dockSlots(tui: TUI) {
  const host = discoverHost(tui);
  const root = layoutRoot(tui);
  if (!host) return undefined;
  if (root !== undefined) {
    const layout = host.layout;
    if (!layout?.editorEntry) return undefined;
    const pending = layout.entries[0]?.component;
    return {
      editor: host.editor,
      document: layout.document instanceof Container ? layout.document : undefined,
      pending: pending instanceof Container && pending !== host.editor ? pending : undefined,
    };
  }
  // Native children are document, pending, status, optional widgetsAbove, editor, optional widgetsBelow, footer.
  const { children, editor } = host;
  const editorIndex = children.indexOf(editor);
  if (editorIndex < 3 || editorIndex > children.length - 2) return undefined;
  const document = children[0];
  const pending = children[1];
  if (document === editor || pending === editor) return undefined;
  return { editor, document, pending };
}

export type DockSlots = NonNullable<ReturnType<typeof dockSlots>>;

interface LayoutCompressClaim {
  readonly descriptor: PropertyDescriptor;
  readonly claims: Set<object>;
}

interface LayoutBasisLayer {
  readonly basis: () => number;
  active: boolean;
}

interface LayoutBasisRecord {
  readonly descriptor: PropertyDescriptor | undefined;
  readonly layers: LayoutBasisLayer[];
}

type Method = (this: unknown, ...args: unknown[]) => unknown;

interface MethodLayer {
  active: boolean;
  wrapper: Method;
  raw: Method;
  readonly belowValue: Method;
  readonly belowDescriptor: PropertyDescriptor | undefined;
}

interface HostHistoryAdapter {
  readonly patch: EditorHistoryPatch;
  active: boolean;
}

interface HostHistoryCoordinator {
  readonly adapters: HostHistoryAdapter[];
  readonly owners: WeakMap<object, HostHistoryAdapter>;
  restore: (() => void) | undefined;
}

interface HostPatchRegistry {
  readonly layoutCompress: WeakMap<StackEntry, LayoutCompressClaim>;
  readonly layoutBasis: WeakMap<StackEntry, LayoutBasisRecord>;
  readonly wrapperOwners: WeakMap<Method, MethodLayer>;
  readonly historyCoordinators: WeakMap<object, HostHistoryCoordinator>;
}

const PATCH_REGISTRY = Symbol.for("@golden-ratio/host/patch-registry");
function patchRegistry(): HostPatchRegistry {
  const globals = globalThis as unknown as Record<symbol, HostPatchRegistry | undefined>;
  return globals[PATCH_REGISTRY] ??= {
    layoutCompress: new WeakMap(),
    layoutBasis: new WeakMap(),
    wrapperOwners: new WeakMap(),
    historyCoordinators: new WeakMap(),
  };
}

export function bindLayoutEntryBasis(component: Component, index: number, basis: () => number): () => void {
  const entry = describe(component)?.entries?.[index];
  if (!entry) throw unsupportedDock();
  const records = patchRegistry().layoutBasis;
  let record = records.get(entry);
  if (!record) {
    const descriptor = Object.getOwnPropertyDescriptor(entry, "basis");
    const created: LayoutBasisRecord = { descriptor, layers: [] };
    record = created;
    records.set(entry, created);
    Object.defineProperty(entry, "basis", {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get: () => {
        for (let index = created.layers.length - 1; index >= 0; index--) {
          const layer = created.layers[index]!;
          if (layer.active) return layer.basis();
        }
        const original = created.descriptor;
        if (!original) return undefined;
        if ("value" in original) return original.value as number | "auto" | undefined;
        return original.get?.call(entry) as number | "auto" | undefined;
      },
    });
  }
  const activeRecord = record;
  const layer: LayoutBasisLayer = { basis, active: true };
  activeRecord.layers.push(layer);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    layer.active = false;
    const index = activeRecord.layers.indexOf(layer);
    if (index >= 0) activeRecord.layers.splice(index, 1);
    if (activeRecord.layers.length > 0) return;
    if (records.get(entry) === activeRecord) records.delete(entry);
    if (activeRecord.descriptor) Object.defineProperty(entry, "basis", activeRecord.descriptor);
    else Reflect.deleteProperty(entry, "basis");
  };
}

export const layoutEntryCompressible = (entry: StackEntry): boolean => Object.getOwnPropertyDescriptor(entry, "minSize")?.writable ?? false;

/** Reclaim a layout entry's minimum size, restoring its exact property descriptor. */
export function compressLayoutEntry(entry: StackEntry): (() => void) | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(entry, "minSize");
  if (!descriptor?.writable) return undefined;
  const registry = patchRegistry().layoutCompress;
  let claim = registry.get(entry);
  if (!claim) {
    const created: LayoutCompressClaim = { descriptor, claims: new Set() };
    claim = created;
    registry.set(entry, created);
  }
  const token = {};
  claim.claims.add(token);
  let active = true;
  entry.minSize = 1;
  return () => {
    if (!active) return;
    active = false;
    const activeClaim = claim;
    activeClaim.claims.delete(token);
    if (activeClaim.claims.size > 0) return;
    if (registry.get(entry) === activeClaim) registry.delete(entry);
    Object.defineProperty(entry, "minSize", activeClaim.descriptor);
  };
}

function findDescriptor(target: object, key: PropertyKey): PropertyDescriptor | undefined {
  let current: object | null = target;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return descriptor;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

function restoreOwn(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

function assignMethod(target: object, key: PropertyKey, value: unknown): void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  const inherited = own ? undefined : findDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: own?.configurable ?? true,
    enumerable: own?.enumerable ?? inherited?.enumerable ?? false,
    writable: true,
    value,
  });
}

function layerBelow(layer: MethodLayer): { value: Method; descriptor: PropertyDescriptor | undefined } {
  const owners = patchRegistry().wrapperOwners;
  let value = layer.belowValue;
  let descriptor = layer.belowDescriptor;
  let owner = owners.get(value);
  while (owner && !owner.active) {
    value = owner.belowValue;
    descriptor = owner.belowDescriptor;
    owner = owners.get(value);
  }
  return { value, descriptor };
}

function invokeBelow(layer: MethodLayer, thisArg: unknown, args: unknown[]): unknown {
  return layerBelow(layer).value.apply(thisArg, args);
}

function methodLayer(target: object, key: PropertyKey, wrap: (original: Method) => Method): MethodLayer {
  const belowValue: unknown = Reflect.get(target, key);
  if (typeof belowValue !== "function") throw new TypeError(`host: ${String(key)} is not a method`);
  const layer: MethodLayer = {
    active: true,
    wrapper: undefined as unknown as Method,
    raw: undefined as unknown as Method,
    belowValue: belowValue as Method,
    belowDescriptor: Object.getOwnPropertyDescriptor(target, key),
  };
  const original: Method = function (this: unknown, ...args: unknown[]) {
    return invokeBelow(layer, this, args);
  };
  layer.raw = wrap(original);
  layer.wrapper = function (this: unknown, ...args: unknown[]) {
    return layer.active ? layer.raw.apply(this, args) : invokeBelow(layer, this, args);
  };
  patchRegistry().wrapperOwners.set(layer.wrapper, layer);
  return layer;
}

interface MethodPatchOptions {
  validate(): void;
}

function installMethodPatch(
  target: object,
  key: PropertyKey,
  wrap: (original: Method) => Method,
  options: MethodPatchOptions,
): () => void {
  options.validate();
  const layer = methodLayer(target, key, wrap);
  assignMethod(target, key, layer.wrapper);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    layer.active = false;
    const own = Object.getOwnPropertyDescriptor(target, key);
    if (!own || !("value" in own) || own.value !== layer.wrapper) return;
    restoreOwn(target, key, layerBelow(layer).descriptor);
  };
}

/** Replace a prototype/object method, preserving its descriptor and restoring only our wrapper. */
function replaceMethod<This, Args extends unknown[], Result>(
  target: object,
  key: PropertyKey,
  wrap: (original: (this: This, ...args: Args) => Result) => (this: This, ...args: Args) => Result,
): () => void {
  return installMethodPatch(
    target,
    key,
    (original) => wrap(original as unknown as (this: This, ...args: Args) => Result) as unknown as Method,
    {
      validate() {
        const descriptor = Object.getOwnPropertyDescriptor(target, key);
        const original: unknown = Reflect.get(target, key);
        if (typeof original !== "function") throw new TypeError(`host: ${String(key)} is not a method`);
        if (descriptor && (!("value" in descriptor) || !descriptor.writable)) throw new TypeError(`host: ${String(key)} is not a writable method`);
      },
    },
  );
}

export interface ComponentMethodPatch {
  render(original: Container["render"]): Container["render"];
  handleMouse(original: Container["handleMouse"]): Container["handleMouse"];
}

/** Wrap a component's render and mouse methods, preserving its descriptors. */
export function patchComponentMethods(target: Container, patch: ComponentMethodPatch, unsupported: () => Error): () => void {
  if (!Object.isExtensible(target)) throw unsupported();
  const validate = (key: "render" | "handleMouse") => () => {
    if (!Object.isExtensible(target)) throw unsupported();
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor && !descriptor.configurable) throw unsupported();
    const method: unknown = Reflect.get(target, key);
    if (typeof method !== "function") throw unsupported();
  };
  const validateRender = validate("render");
  const validateMouse = validate("handleMouse");
  validateRender();
  validateMouse();
  const disposers: (() => void)[] = [];
  try {
    disposers.push(installMethodPatch(
      target,
      "render",
      (original) => patch.render(original as unknown as Container["render"]) as unknown as Method,
      { validate: validateRender },
    ));
    disposers.push(installMethodPatch(
      target,
      "handleMouse",
      (original) => patch.handleMouse(original as unknown as Container["handleMouse"]) as unknown as Method,
      { validate: validateMouse },
    ));
  } catch (error) {
    for (const dispose of disposers) dispose();
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}

export const userMessageId = (component: UserMessageComponent): string | undefined => (component as unknown as { messageId?: string }).messageId;

interface NativeMarkdown { paddingX: number; paddingY: number; defaultTextStyle?: DefaultTextStyle }

export function resetUserMarkdownStyle(markdown: Markdown): void {
  const native = markdown as unknown as NativeMarkdown;
  native.paddingX = native.paddingY = 0;
  if (native.defaultTextStyle) native.defaultTextStyle.bgColor = undefined;
}

type AssistantUpdate = AssistantMessageComponent["updateContent"];
type AssistantUpdateArgs = [Parameters<AssistantUpdate>[0], Parameters<AssistantUpdate>[1] | undefined];

export function assistantRenderState(component: AssistantMessageComponent) {
  const outputPad: unknown = Reflect.get(component, "outputPad");
  return {
    padding: typeof outputPad === "number" && Number.isFinite(outputPad) ? Math.max(0, Math.floor(outputPad)) : 1,
    streaming: Reflect.get(component, "isStreaming") === true,
  };
}

export const mouseRegionChild = (region: MouseRegion): Component | undefined => Reflect.get(region, "child") as Component | undefined;
export function setMouseRegionChild(region: MouseRegion, child: Component): void {
  Reflect.set(region, "child", child);
}

interface ToolRenderState { expanded: boolean; showImages: boolean }

export function toolDisplayState(component: ToolExecutionComponent): ToolRenderState {
  return {
    expanded: (component as unknown as ToolRenderState).expanded,
    showImages: (component as unknown as ToolRenderState).showImages,
  };
}

export function setToolShowImages(component: ToolExecutionComponent, showImages: boolean): void {
  (component as unknown as { showImages: boolean }).showImages = showImages;
}

export function patchUserMessageRebuild(rebuild: (component: UserMessageComponent, original: () => void) => void): () => void {
  return replaceMethod<UserMessageComponent, [], void>(UserMessageComponent.prototype, "rebuild", (original) =>
    function (this: UserMessageComponent) {
      rebuild(this, () => original.call(this));
    });
}

export function patchAssistantUpdateContent(
  update: (component: AssistantMessageComponent, ...args: [...AssistantUpdateArgs, original: () => void]) => void,
): () => void {
  return replaceMethod<AssistantMessageComponent, AssistantUpdateArgs, void>(
    AssistantMessageComponent.prototype,
    "updateContent",
    (original) => function (this: AssistantMessageComponent, ...args: AssistantUpdateArgs) {
      const isStreaming = args[1] === undefined ? Reflect.get(this, "isStreaming") === true : args[1];
      update(this, args[0], isStreaming, () => original.call(this, ...args));
    },
  );
}

export function patchToolUpdateDisplay(update: (component: ToolExecutionComponent, original: () => void) => void): () => void {
  return replaceMethod<ToolExecutionComponent, [], void>(ToolExecutionComponent.prototype, "updateDisplay", (original) =>
    function (this: ToolExecutionComponent) {
      update(this, () => original.call(this));
    });
}

interface EditorHistoryControls { handleInput(data: string): void; addToHistory(text: string): void }

export interface EditorHistoryPatch {
  addToHistory(editor: CustomEditor, text: string, original: (text: string) => void): void;
  handleInput(editor: CustomEditor, data: string, original: EditorHistoryControls): void;
}

function historyOwner(coordinator: HostHistoryCoordinator, editor: object): HostHistoryAdapter | undefined {
  const current = coordinator.owners.get(editor);
  if (current?.active) return current;
  const next = coordinator.adapters.at(-1);
  if (next) coordinator.owners.set(editor, next);
  else coordinator.owners.delete(editor);
  return next;
}

export function patchEditorHistory(patch: EditorHistoryPatch): () => void {
  const prototype = CustomEditor.prototype;
  const registry = patchRegistry();
  let coordinator = registry.historyCoordinators.get(prototype);
  if (!coordinator) {
    const nativeAdd: unknown = Reflect.get(prototype, "addToHistory");
    const nativeHandle: unknown = Reflect.get(prototype, "handleInput");
    if (typeof nativeAdd !== "function" || typeof nativeHandle !== "function") {
      throw new TypeError("host: editor history methods are unavailable");
    }
    const rawAdd = nativeAdd as (this: CustomEditor, text: string) => void;
    const rawHandle = nativeHandle as (this: CustomEditor, data: string) => void;
    const created: HostHistoryCoordinator = {
      adapters: [],
      owners: new WeakMap(),
      restore: undefined,
    };
    const restoreAdd = replaceMethod<CustomEditor, [string], void>(prototype, "addToHistory", (original) =>
      function (this: CustomEditor, text: string) {
        const adapter = historyOwner(created, this);
        if (!adapter) {
          original.call(this, text);
          return;
        }
        adapter.patch.addToHistory(this, text, (value) => rawAdd.call(this, value));
      });
    let restoreHandle: (() => void) | undefined;
    try {
      restoreHandle = replaceMethod<CustomEditor, [string], void>(prototype, "handleInput", (original) =>
        function (this: CustomEditor, data: string) {
          const adapter = historyOwner(created, this);
          if (!adapter) {
            original.call(this, data);
            return;
          }
          adapter.patch.handleInput(this, data, {
            handleInput: (value) => rawHandle.call(this, value),
            addToHistory: (text) => rawAdd.call(this, text),
          });
        });
    } catch (error) {
      restoreAdd();
      throw error;
    }
    created.restore = () => {
      restoreHandle();
      restoreAdd();
    };
    registry.historyCoordinators.set(prototype, created);
    coordinator = created;
  }
  const activeCoordinator = coordinator;
  const adapter: HostHistoryAdapter = { patch, active: true };
  activeCoordinator.adapters.push(adapter);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    adapter.active = false;
    const index = activeCoordinator.adapters.indexOf(adapter);
    if (index >= 0) activeCoordinator.adapters.splice(index, 1);
    if (activeCoordinator.adapters.length > 0) return;
    if (registry.historyCoordinators.get(prototype) === activeCoordinator) registry.historyCoordinators.delete(prototype);
    const restore = activeCoordinator.restore;
    activeCoordinator.restore = undefined;
    restore?.();
  };
}

export interface CopyCommandOptions {
  flashConfirmation?: boolean;
  preferSelection?: boolean;
}

export function patchCopyCommand(
  intercept: (
    options: CopyCommandOptions | undefined,
    original: (options?: CopyCommandOptions) => Promise<void>,
  ) => Promise<void>,
): () => void {
  return replaceMethod<InteractiveMode, [CopyCommandOptions?], Promise<void>>(
    InteractiveMode.prototype,
    "handleCopyCommand",
    (original) => function (this: InteractiveMode, options?: CopyCommandOptions) {
      return intercept(options, (next) => original.call(this, next));
    },
  );
}

function hookRegistry<L>(install: (listeners: Map<Component, L>) => () => void): (editor: Component, listener: L) => () => void {
  type Hook = { readonly listeners: Map<Component, L>; readonly registrations: Map<Component, object>; restore(): void };
  let hook: Hook | undefined;
  return (editor, listener) => {
    if (hook?.listeners.has(editor)) throw unsupportedDock();
    if (!hook) {
      const listeners = new Map<Component, L>();
      const restore = install(listeners);
      hook = { listeners, registrations: new Map(), restore };
    }
    const active = hook;
    const token = {};
    active.listeners.set(editor, listener);
    active.registrations.set(editor, token);
    let activeRegistration = true;
    return () => {
      if (!activeRegistration) return;
      activeRegistration = false;
      if (active.registrations.get(editor) !== token) return;
      active.registrations.delete(editor);
      active.listeners.delete(editor);
      if (active.listeners.size > 0) return;
      active.restore();
      if (hook === active) hook = undefined;
    };
  };
}

export type DockMountListener = (tui: TuiAltScreen, root: Component) => Component;
export type DockRenderListener = (tui: TuiMainScreen, width: number, render: Component["render"]) => readonly string[];

function listenerFor<L>(listeners: Map<Component, L>, tui: TUI, root?: Component): L | undefined {
  // Renderers run every frame; resolve the listener from direct children before touching layout metadata.
  for (const child of tui.children) {
    const direct = listeners.get(child);
    if (direct) return direct;
  }
  if (!root) return undefined;
  const seen = new Set<Component>();
  const pending = [root];
  while (pending.length > 0) {
    const component = pending.pop()!;
    if (seen.has(component)) continue;
    seen.add(component);
    if (listeners.has(component)) return listeners.get(component);
    const entries = describe(component)?.entries;
    if (Array.isArray(entries)) {
      pending.push(...entries.map(asStackEntry)
        .filter((entry): entry is StackEntry => entry !== undefined)
        .map((entry) => entry.component)
        .reverse());
    }
  }
  return undefined;
}

const mountRegistry = hookRegistry<DockMountListener>((listeners) =>
  replaceMethod<TuiAltScreen, [Component | undefined], void>(
    TuiAltScreen.prototype,
    "setLayoutRoot",
    (original) => function (this: TuiAltScreen, root: Component | undefined) {
      if (root) {
        try {
          root = listenerFor(listeners, this, root)?.(this, root) ?? root;
        } catch {
          // A layout the watcher cannot consume must not abort a host renderer switch; a fresh renderer still needs the native root while an existing root stays intact.
          if (layoutRoot(this) === undefined) original.call(this, root);
          return;
        }
      }
      original.call(this, root);
    },
  ));

export const watchDockMount = (editor: Component, listener: DockMountListener): () => void => mountRegistry(editor, listener);

const renderRegistry = hookRegistry<DockRenderListener>((listeners) =>
  replaceMethod<TuiMainScreen, [number], readonly string[]>(
    TuiMainScreen.prototype,
    "render",
    (original) => function (this: TuiMainScreen, width: number) {
      try {
        return listenerFor(listeners, this)?.(this, width, original) ?? original.call(this, width);
      } catch {
        /* a render listener failure falls back to the native renderer. */
        return original.call(this, width);
      }
    },
  ));

export const watchDockRender = (editor: Component, listener: DockRenderListener): () => void => renderRegistry(editor, listener);

type PromptBuilder = { buildSystemPromptSections(options: BuildSystemPromptOptions): Record<string, string> };
let promptBuilder: Promise<PromptBuilder> | undefined;

/** pi does not export its section renderer through the extension API. */
export async function nativePromptSections(options: BuildSystemPromptOptions): Promise<Record<string, string>> {
  promptBuilder ??= import(pathToFileURL(join(getPackageDir(), "dist/core/system-prompt.js")).href)
    .then((module: unknown) => {
      if (!isObject(module) || typeof module.buildSystemPromptSections !== "function") {
        throw new Error("this Pi version does not expose its native prompt section renderer");
      }
      return module as unknown as PromptBuilder;
    })
    .catch((error: unknown) => {
      promptBuilder = undefined;
      throw error;
    });
  return (await promptBuilder).buildSystemPromptSections(options);
}
