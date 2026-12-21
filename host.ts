import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AssistantMessageComponent,
  CustomEditor,
  getPackageDir,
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

/** Native order fallback for fixtures and custom editors that expose no Editor component. */
const NATIVE_EDITOR_CHILD = 4;
export const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

export type LayoutNode = { type: string; gap?: number; entries?: readonly StackEntry[]; component?: Component };

export function describe(component: Component): LayoutNode | undefined {
  const read = (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE];
  return typeof read === "function" ? read.call(component) : undefined;
}

export function hasLayoutNode(component: Component): boolean {
  return LAYOUT_NODE in component;
}

export function layoutRoot(tui: TUI): unknown {
  return "layoutRoot" in tui ? tui.layoutRoot : undefined;
}

export function dockMode(tui: TUI): "regular" | "fullscreen" | undefined {
  const mode: unknown = tui.mode;
  return mode === "regular" || mode === "fullscreen" ? mode : undefined;
}

export function isStackRoot(root: unknown): root is VStack {
  return root instanceof VStack;
}

export function hasLeadingSpacer(container: Container, width: number): boolean {
  const first = container.children[0];
  return first instanceof Spacer && first.constructor === Spacer && first.render === Spacer.prototype.render &&
    first.render(width).length === 1;
}

const unsupportedDock = () => new Error("piutify: unsupported native input dock layout");

export interface DockHost {
  readonly children: Container[];
  readonly above: Container;
  readonly editor: Container;
}

const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

function asStackEntry(value: unknown): StackEntry | undefined {
  if (typeof value !== "object" || value === null || !("component" in value)) return undefined;
  const component: unknown = value.component;
  if (typeof component !== "object" || component === null) return undefined;
  return value as StackEntry;
}

function stackNode(component: Component): { entries: StackEntry[] } | undefined {
  const node = describe(component);
  if (node?.type !== "vstack" || node.gap !== 0 || !isArray(node.entries)) return undefined;
  const entries: StackEntry[] = [];
  for (const value of node.entries) {
    const entry = asStackEntry(value);
    if (!entry) return undefined;
    entries.push(entry);
  }
  return { entries };
}

function* layoutComponents(component: Component): Generator<Component> {
  const seen = new Set<Component>();
  const visit = function* (current: Component): Generator<Component> {
    if (seen.has(current)) return;
    seen.add(current);
    yield current;
    const node = describe(current);
    if (!node || !isArray(node.entries)) return;
    for (const value of node.entries) {
      const entry = asStackEntry(value);
      if (entry) yield* visit(entry.component);
    }
  };
  yield* visit(component);
}

function isEditorComponent(component: Component): boolean {
  if (component instanceof Editor) return true;
  const candidate = component as unknown as Record<string, unknown>;
  return typeof candidate.getText === "function" && typeof candidate.setText === "function" &&
    typeof candidate.handleInput === "function";
}

function subtreeHasEditor(component: Component): boolean {
  if (isEditorComponent(component)) return true;
  if (!(component instanceof Container)) return false;
  return component.children.some((child) => subtreeHasEditor(child));
}

/** Locate the native direct child that holds the active editor by identity, not child index. */
function findEditorChild(tui: TUI): Container | undefined {
  const matches = tui.children.filter((child): child is Container => child instanceof Container && subtreeHasEditor(child));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return undefined;
  // Fixtures and custom editors without an Editor instance still follow the supported native order.
  const fallback = tui.children[NATIVE_EDITOR_CHILD];
  return fallback instanceof Container ? fallback : undefined;
}

function startsWithNativeSpacer(container: Container): boolean {
  const first = container.children[0];
  return first instanceof Spacer && first.constructor === Spacer && first.render === Spacer.prototype.render;
}

function findAboveFromRoot(tui: TUI, editor: Container): Container | undefined {
  const root = layoutRoot(tui);
  if (!(root instanceof VStack)) return undefined;
  const entry = dockEditorEntry(tui, root);
  if (!entry || entry.component !== editor) return undefined;
  const rootStack = stackNode(root);
  if (!rootStack) return undefined;
  for (const rootEntry of rootStack.entries) {
    if (!(rootEntry.component instanceof VStack)) continue;
    const dockStack = stackNode(rootEntry.component);
    if (!dockStack) continue;
    const index = dockStack.entries.indexOf(entry);
    if (index < 0) continue;
    const candidate = dockStack.entries[index - 1]?.component;
    return candidate instanceof Container ? candidate : undefined;
  }
  return undefined;
}

/** The widget-above container keeps its identity even when the native child array is reordered. */
function findAboveContainer(tui: TUI, children: readonly Container[], editor: Container): Container | undefined {
  const fromRoot = findAboveFromRoot(tui, editor);
  if (fromRoot) return fromRoot;
  const spaced = children.filter((child) => child !== editor && startsWithNativeSpacer(child));
  if (spaced.length === 1) return spaced[0];
  const predecessor = children[children.indexOf(editor) - 1];
  return predecessor instanceof Container ? predecessor : undefined;
}

export function dockHost(tui: TUI): DockHost | undefined {
  const children = [...tui.children];
  if (children.length === 0 || new Set(children).size !== children.length) return undefined;
  if (!children.every((child): child is Container => child instanceof Container)) return undefined;
  const editor = findEditorChild(tui);
  if (!editor) return undefined;
  const above = findAboveContainer(tui, children, editor);
  if (!above) return undefined;
  return { children, above, editor };
}

interface DockLayout {
  readonly document: Component;
  readonly entries: readonly StackEntry[];
  readonly editorEntry?: StackEntry;
}

function dockLayout(tui: TUI, root: unknown): DockLayout | undefined {
  // pi has no public layout-root getter; locate the transcript and dock structurally before editing them.
  if (!(root instanceof VStack)) return undefined;
  const rootStack = stackNode(root);
  if (!rootStack) return undefined;
  const directChildren = new Set<Component>(tui.children);
  let transcript: ScrollView | undefined;
  let dock: VStack | undefined;
  for (const entry of rootStack.entries) {
    const component = entry.component;
    if (component instanceof ScrollView) {
      const scroll = describe(component);
      if (scroll?.type !== "scroll" || !scroll.component || !directChildren.has(scroll.component) || transcript) return undefined;
      transcript = component;
    } else if (component instanceof VStack) {
      if (dock) return undefined;
      dock = component;
    } else {
      return undefined;
    }
  }
  if (!transcript || !dock) return undefined;
  const layout = stackNode(dock);
  if (!layout || layout.entries.length < 4) return undefined;
  const editorChild = findEditorChild(tui);
  if (!editorChild) return undefined;
  const transcriptChild = describe(transcript)?.component;
  const seen = new Set<Component>();
  let editorEntry: StackEntry | undefined;
  for (const entry of layout.entries) {
    const component = entry.component;
    if (!directChildren.has(component) || seen.has(component) || component === transcriptChild) return undefined;
    seen.add(component);
    if (component === editorChild) editorEntry = entry;
  }
  if (!transcriptChild) return undefined;
  return { document: transcriptChild, entries: layout.entries, editorEntry };
}

export function dockEditorEntry(tui: TUI, root: unknown): StackEntry | undefined {
  return dockLayout(tui, root)?.editorEntry;
}

export interface DockSlots {
  readonly editor: Container;
  readonly document?: Container;
  readonly pending?: Container;
}

/** Structurally locate the editor and the transcript/pending containers conversation columns patch. */
export function dockSlots(tui: TUI): DockSlots | undefined {
  const host = dockHost(tui);
  if (!host) return undefined;
  const root = layoutRoot(tui);
  if (root !== undefined) {
    const layout = dockLayout(tui, root);
    if (!layout?.editorEntry) return undefined;
    const pending = layout.entries[0]?.component;
    return {
      editor: host.editor,
      document: layout.document instanceof Container ? layout.document : undefined,
      pending: pending instanceof Container && pending !== host.editor ? pending : undefined,
    };
  }
  // Without layout metadata the native child array is the only signal. Verify the native mount
  // contract around the structurally located editor before trusting positional slots.
  const children = host.children;
  const editorIndex = children.indexOf(host.editor);
  const expectedEditor = children.length === 7 ? 4 : children.length === 5 ? 3 : -1;
  if (editorIndex !== expectedEditor) return undefined;
  return { editor: host.editor, document: children[0], pending: children[1] };
}

export function bindLayoutEntryBasis(component: Component, index: number, basis: () => number): void {
  const entry = describe(component)?.entries?.[index];
  if (!entry) throw unsupportedDock();
  Object.defineProperty(entry, "basis", { configurable: true, enumerable: true, get: basis });
}

export function layoutEntryCompressible(entry: StackEntry): boolean {
  return Object.getOwnPropertyDescriptor(entry, "minSize")?.writable ?? false;
}

/** Reclaim a layout entry's minimum size, restoring its exact property descriptor. */
export function compressLayoutEntry(entry: StackEntry): (() => void) | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(entry, "minSize");
  if (!descriptor?.writable) return undefined;
  entry.minSize = 1;
  return () => Object.defineProperty(entry, "minSize", descriptor);
}

function currentOwnValue(target: object, key: PropertyKey): unknown {
  const value: unknown = Object.getOwnPropertyDescriptor(target, key)?.value;
  return value;
}

function restoreOwn(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

function preservedMethodDescriptor(descriptor: PropertyDescriptor | undefined, key: PropertyKey): Omit<PropertyDescriptor, "value"> {
  if (!descriptor) return { configurable: true, enumerable: true, writable: true };
  if (!("value" in descriptor) || !descriptor.writable) throw new TypeError(`host: ${String(key)} is not a writable method`);
  return { configurable: descriptor.configurable ?? false, enumerable: descriptor.enumerable ?? false, writable: true };
}

/** Replace a prototype/object method, preserving its descriptor and restoring only our wrapper. */
function replaceMethod<This, Args extends unknown[], Result>(
  target: object,
  key: PropertyKey,
  wrap: (original: (this: This, ...args: Args) => Result) => (this: This, ...args: Args) => Result,
  install?: (descriptor: PropertyDescriptor | undefined) => Omit<PropertyDescriptor, "value">,
): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  const original: unknown = Reflect.get(target, key);
  if (typeof original !== "function") throw new TypeError(`host: ${String(key)} is not a method`);
  const wrapper = wrap(original as (this: This, ...args: Args) => Result);
  const flags = install?.(descriptor) ?? preservedMethodDescriptor(descriptor, key);
  Object.defineProperty(target, key, { ...flags, value: wrapper });
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (!Object.is(currentOwnValue(target, key), wrapper)) return;
    restoreOwn(target, key, descriptor);
  };
}

export interface ComponentMethodPatch {
  render(original: Container["render"]): Container["render"];
  handleMouse(original: Container["handleMouse"]): Container["handleMouse"];
}

/** Wrap a component's render and mouse methods, preserving its descriptors. */
export function patchComponentMethods(target: Container, patch: ComponentMethodPatch, unsupported: () => Error): () => void {
  if (!Object.isExtensible(target)) throw unsupported();
  const renderDescriptor = Object.getOwnPropertyDescriptor(target, "render");
  const mouseDescriptor = Object.getOwnPropertyDescriptor(target, "handleMouse");
  if ((renderDescriptor && !renderDescriptor.configurable) || (mouseDescriptor && !mouseDescriptor.configurable)) throw unsupported();
  const nativeRender: unknown = Reflect.get(target, "render");
  const nativeMouse: unknown = Reflect.get(target, "handleMouse");
  const render = patch.render(nativeRender as Container["render"]);
  const handleMouse = patch.handleMouse(nativeMouse as Container["handleMouse"]);
  Object.defineProperties(target, {
    render: { configurable: true, enumerable: true, writable: true, value: render },
    handleMouse: { configurable: true, enumerable: true, writable: true, value: handleMouse },
  });
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (Object.is(currentOwnValue(target, "render"), render)) restoreOwn(target, "render", renderDescriptor);
    if (Object.is(currentOwnValue(target, "handleMouse"), handleMouse)) restoreOwn(target, "handleMouse", mouseDescriptor);
  };
}

export function userMessageId(component: UserMessageComponent): string | undefined {
  const { messageId } = component as unknown as { messageId?: string };
  return messageId;
}

export function resetUserMarkdownStyle(markdown: Markdown): void {
  const native = markdown as unknown as { paddingX: number; paddingY: number; defaultTextStyle?: DefaultTextStyle };
  native.paddingX = native.paddingY = 0;
  if (native.defaultTextStyle) native.defaultTextStyle.bgColor = undefined;
}

type AssistantUpdate = AssistantMessageComponent["updateContent"];
type AssistantMessagePayload = Parameters<AssistantUpdate>[0];
type AssistantStreaming = Parameters<AssistantUpdate>[1];

export function assistantRenderState(component: AssistantMessageComponent): { padding: number; streaming: boolean } {
  const outputPad: unknown = Reflect.get(component, "outputPad");
  const streaming: unknown = Reflect.get(component, "isStreaming");
  return {
    padding: typeof outputPad === "number" && Number.isFinite(outputPad) ? Math.max(0, Math.floor(outputPad)) : 1,
    streaming: streaming === true,
  };
}

export function mouseRegionChild(region: MouseRegion): Component | undefined {
  const child: unknown = Reflect.get(region, "child");
  return child as Component | undefined;
}

export function setMouseRegionChild(region: MouseRegion, child: Component): void {
  Reflect.set(region, "child", child);
}

export function toolDisplayState(component: ToolExecutionComponent): { expanded: boolean; showImages: boolean } {
  const tool = component as unknown as { expanded: boolean; showImages: boolean };
  return { expanded: tool.expanded, showImages: tool.showImages };
}

export function setToolShowImages(component: ToolExecutionComponent, showImages: boolean): void {
  (component as unknown as { showImages: boolean }).showImages = showImages;
}

export function patchUserMessageRebuild(rebuild: (component: UserMessageComponent, original: () => void) => void): () => void {
  const prototype = UserMessageComponent.prototype as unknown as { rebuild(this: UserMessageComponent): void };
  return replaceMethod<UserMessageComponent, [], void>(prototype, "rebuild", (original) =>
    function (this: UserMessageComponent) { rebuild(this, () => original.call(this)); });
}

export function patchAssistantUpdateContent(
  update: (component: AssistantMessageComponent, message: AssistantMessagePayload, isStreaming: AssistantStreaming, original: () => void) => void,
): () => void {
  return replaceMethod<AssistantMessageComponent, [AssistantMessagePayload, AssistantStreaming], void>(AssistantMessageComponent.prototype, "updateContent", (original) =>
    function (this: AssistantMessageComponent, message: AssistantMessagePayload, isStreaming: AssistantStreaming) {
      update(this, message, isStreaming, () => original.call(this, message, isStreaming));
    });
}

export function patchToolUpdateDisplay(update: (component: ToolExecutionComponent, original: () => void) => void): () => void {
  const prototype = ToolExecutionComponent.prototype as unknown as { updateDisplay(this: ToolExecutionComponent): void };
  return replaceMethod<ToolExecutionComponent, [], void>(prototype, "updateDisplay", (original) =>
    function (this: ToolExecutionComponent) { update(this, () => original.call(this)); });
}

export interface EditorHistoryPatch {
  addToHistory(editor: CustomEditor, text: string, original: (text: string) => void): void;
  handleInput(editor: CustomEditor, data: string, original: { handleInput(data: string): void; addToHistory(text: string): void }): void;
}

export function patchEditorHistory(patch: EditorHistoryPatch): () => void {
  const prototype = CustomEditor.prototype;
  let nativeAdd: ((this: CustomEditor, text: string) => void) | undefined;
  const restoreAdd = replaceMethod<CustomEditor, [string], void>(prototype, "addToHistory", (original) => {
    nativeAdd = original;
    return function (this: CustomEditor, text: string) {
      patch.addToHistory(this, text, (value) => original.call(this, value));
    };
  });
  let restoreHandle: () => void;
  try {
    restoreHandle = replaceMethod<CustomEditor, [string], void>(prototype, "handleInput", (original) =>
      function (this: CustomEditor, data: string) {
        patch.handleInput(this, data, {
          handleInput: (value) => original.call(this, value),
          addToHistory: (text) => { nativeAdd?.call(this, text); },
        });
      });
  } catch (error) {
    restoreAdd();
    throw error;
  }
  return () => {
    restoreAdd();
    restoreHandle();
  };
}

interface Hook<L> {
  readonly listeners: Map<Component, L>;
  restore(): void;
}

function hookRegistry<L>(install: (listeners: Map<Component, L>) => () => void): (editor: Component, listener: L) => () => void {
  let hook: Hook<L> | undefined;
  return (editor, listener) => {
    if (hook?.listeners.has(editor)) throw unsupportedDock();
    let active = hook;
    if (!active) {
      const listeners = new Map<Component, L>();
      active = { listeners, restore: install(listeners) };
      hook = active;
    }
    active.listeners.set(editor, listener);
    return () => {
      active.listeners.delete(editor);
      if (active.listeners.size === 0) {
        active.restore();
        if (hook === active) hook = undefined;
      }
    };
  };
}

export type DockMountListener = (tui: TuiAltScreen, root: Component) => Component;
export type DockRenderListener = (tui: TuiMainScreen, width: number, render: Component["render"]) => readonly string[];

function listenerFor<L>(listeners: Map<Component, L>, tui: TUI, root?: Component): L | undefined {
  const editor = findEditorChild(tui);
  if (editor) {
    const listener = listeners.get(editor);
    if (listener) return listener;
  }
  for (const child of tui.children) {
    const listener = listeners.get(child);
    if (listener) return listener;
  }
  if (root) {
    for (const component of layoutComponents(root)) {
      const listener = listeners.get(component);
      if (listener) return listener;
    }
  }
  return undefined;
}

const mountRegistry = hookRegistry<DockMountListener>((listeners) => {
  const prototype = TuiAltScreen.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "setLayoutRoot");
  if (!descriptor?.writable || typeof descriptor.value !== "function") return () => {};
  try {
    return replaceMethod<TuiAltScreen, [Component | undefined], void>(prototype, "setLayoutRoot", (original) =>
      function (this: TuiAltScreen, root: Component | undefined) {
        if (root) {
          let listener: DockMountListener | undefined;
          try {
            listener = listenerFor(listeners, this, root);
            if (listener) root = listener(this, root);
          } catch {
            // A layout the watcher cannot consume must not abort a host renderer switch.
            // A fresh renderer still needs the native root; an existing root is kept intact.
            if (layoutRoot(this) === undefined) original.call(this, root);
            return;
          }
        }
        original.call(this, root);
      });
  } catch {
    return () => {};
  }
});

export function watchDockMount(editor: Component, listener: DockMountListener): () => void {
  return mountRegistry(editor, listener);
}

const renderRegistry = hookRegistry<DockRenderListener>((listeners) => {
  const prototype = TuiMainScreen.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "render");
  if ((descriptor && !descriptor.configurable) || !Object.isExtensible(prototype)) return () => {};
  try {
    return replaceMethod<TuiMainScreen, [number], readonly string[]>(prototype, "render", (original) =>
      function (this: TuiMainScreen, width: number) {
        try {
          const listener = listenerFor(listeners, this);
          if (listener) return listener(this, width, original);
        } catch { /* a render listener failure falls back to the native renderer. */ }
        return original.call(this, width);
      }, () => ({ configurable: true, writable: true }));
  } catch {
    return () => {};
  }
});

export function watchDockRender(editor: Component, listener: DockRenderListener): () => void {
  return renderRegistry(editor, listener);
}

type PromptBuilder = { buildSystemPromptSections(options: BuildSystemPromptOptions): Record<string, string> };
let promptBuilder: Promise<PromptBuilder> | undefined;

/** pi does not export its section renderer through the extension API. */
export async function nativePromptSections(options: BuildSystemPromptOptions): Promise<Record<string, string>> {
  let builder = promptBuilder;
  if (!builder) {
    builder = import(pathToFileURL(join(getPackageDir(), "dist/core/system-prompt.js")).href).then((module: unknown) => {
      if (module === null || typeof module !== "object" || !("buildSystemPromptSections" in module) || typeof module.buildSystemPromptSections !== "function") {
        throw new Error("this Pi version does not expose its native prompt section renderer");
      }
      return module as PromptBuilder;
    });
    promptBuilder = builder;
    void builder.catch(() => {
      if (promptBuilder === builder) promptBuilder = undefined;
    });
  }
  return (await builder).buildSystemPromptSections(options);
}
