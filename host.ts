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

/** native TUI children ordered transcript, pending, status, prompt dock, editor, below, footer. */
export const TUI_CHILD_COUNT = 7;
export const TRANSCRIPT_CHILD = 0;
export const PROMPT_DOCK_CHILD = 3;
export const EDITOR_CHILD = 4;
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
}

export function dockHost(tui: TUI): DockHost | undefined {
  const children = [...tui.children];
  if (children.length !== TUI_CHILD_COUNT || new Set(children).size !== TUI_CHILD_COUNT) return undefined;
  const containers = children.filter((child): child is Container => child instanceof Container);
  if (containers.length !== TUI_CHILD_COUNT) return undefined;
  const above = containers[PROMPT_DOCK_CHILD];
  if (!above || above.render !== Container.prototype.render || above.handleMouse !== Container.prototype.handleMouse || !Object.isExtensible(above)) {
    return undefined;
  }
  for (const key of ["render", "handleMouse"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(above, key);
    if (descriptor && !descriptor.configurable) return undefined;
  }
  return { children: containers, above };
}

const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

export function dockEditorEntry(tui: TUI, root: unknown): StackEntry | undefined {
  // pi 1.8 has no public layout-root getter; validate the whole native dock before editing it.
  if (!(root instanceof VStack)) return undefined;
  const node = describe(root);
  if (node?.type !== "vstack" || node.gap !== 0 || !isArray(node.entries) || node.entries.length !== 2) return undefined;
  const transcript = node.entries[0]?.component;
  const dock = node.entries[1]?.component;
  if (!(transcript instanceof ScrollView) || describe(transcript)?.component !== tui.children[TRANSCRIPT_CHILD] || !(dock instanceof VStack)) {
    return undefined;
  }
  const layout = describe(dock);
  if (layout?.type !== "vstack" || layout.gap !== 0 || !isArray(layout.entries) || layout.entries.length !== 6 ||
      layout.entries.some((entry: unknown, index) => !entry || typeof entry !== "object" || !("component" in entry) || entry.component !== tui.children[index + 1])) {
    return undefined;
  }
  return layout.entries.find((entry) => entry.component === tui.children[EDITOR_CHILD]);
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

const mountRegistry = hookRegistry<DockMountListener>((listeners) => {
  const prototype = TuiAltScreen.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "setLayoutRoot");
  if (!descriptor?.writable || typeof descriptor.value !== "function") throw unsupportedDock();
  return replaceMethod<TuiAltScreen, [Component | undefined], void>(prototype, "setLayoutRoot", (original) =>
    function (this: TuiAltScreen, root: Component | undefined) {
      const editor = this.children[EDITOR_CHILD];
      if (root && editor) root = listeners.get(editor)?.(this, root) ?? root;
      original.call(this, root);
    });
});

export function watchDockMount(editor: Component, listener: DockMountListener): () => void {
  return mountRegistry(editor, listener);
}

const renderRegistry = hookRegistry<DockRenderListener>((listeners) => {
  const prototype = TuiMainScreen.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "render");
  if ((descriptor && !descriptor.configurable) || !Object.isExtensible(prototype)) throw unsupportedDock();
  return replaceMethod<TuiMainScreen, [number], readonly string[]>(prototype, "render", (original) =>
    function (this: TuiMainScreen, width: number) {
      const editor = this.children[EDITOR_CHILD];
      const listener = editor && listeners.get(editor);
      return listener ? listener(this, width, original) : original.call(this, width);
    }, () => ({ configurable: true, writable: true }));
});

export function watchDockRender(editor: Component, listener: DockRenderListener): () => void {
  return renderRegistry(editor, listener);
}

type PromptBuilder = { buildSystemPromptSections(options: BuildSystemPromptOptions): Record<string, string> };
let promptBuilder: Promise<PromptBuilder> | undefined;

/** pi does not export its section renderer through the extension API. */
export async function nativePromptSections(options: BuildSystemPromptOptions): Promise<Record<string, string>> {
  promptBuilder ??= import(pathToFileURL(join(getPackageDir(), "dist/core/system-prompt.js")).href).then((module: unknown) => {
    if (module === null || typeof module !== "object" || !("buildSystemPromptSections" in module) || typeof module.buildSystemPromptSections !== "function") {
      throw new Error("this Pi version does not expose its native prompt section renderer");
    }
    return module as PromptBuilder;
  });
  return (await promptBuilder).buildSystemPromptSections(options);
}
