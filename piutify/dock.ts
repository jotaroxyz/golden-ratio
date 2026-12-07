import { compositeTuiLine, Container, HStack, isViewportTUI, ScrollView, Spacer, TuiAltScreen, TuiMainScreen, VStack, type Component, type StackEntry, type TUI } from "@earendil-works/pi-tui";

const layoutNode = Symbol.for("@earendil-works/pi-tui/layout-node");
type LayoutNode = { type: string; gap?: number; entries?: readonly StackEntry[]; component?: Component };

function describe(component: Component): LayoutNode | undefined {
  const read = (component as Component & { [layoutNode]?: () => LayoutNode })[layoutNode];
  return typeof read === "function" ? read.call(component) : undefined;
}

const unsupported = () => new Error("piutify: unsupported native input dock layout");
const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

type MountListener = (tui: TuiAltScreen, root: Component) => Component;
let mountHook: { listeners: Map<Component, MountListener>; restore(): void } | undefined;

function watchMount(editor: Component, listener: MountListener): () => void {
  if (mountHook?.listeners.has(editor)) throw unsupported();
  if (!mountHook) {
    const prototype = TuiAltScreen.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "setLayoutRoot");
    if (!descriptor?.writable || typeof descriptor.value !== "function") throw unsupported();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
    const original = prototype.setLayoutRoot;
    const listeners = new Map<Component, MountListener>();
    const wrapped: typeof original = function (this: TuiAltScreen, root) {
      const editor = this.children[4];
      if (root && editor) root = listeners.get(editor)?.(this, root) ?? root;
      original.call(this, root);
    };
    Object.defineProperty(prototype, "setLayoutRoot", { ...descriptor, value: wrapped });
    mountHook = {
      listeners,
      restore() {
        if (prototype.setLayoutRoot === wrapped) Object.defineProperty(prototype, "setLayoutRoot", descriptor);
      },
    };
  }
  const hook = mountHook;
  hook.listeners.set(editor, listener);
  return () => {
    hook.listeners.delete(editor);
    if (hook.listeners.size === 0) {
      hook.restore();
      if (mountHook === hook) mountHook = undefined;
    }
  };
}

type RenderListener = (tui: TuiMainScreen, width: number, render: Component["render"]) => readonly string[];
let renderHook: { listeners: Map<Component, RenderListener>; restore(): void } | undefined;

function watchRender(editor: Component, listener: RenderListener): () => void {
  if (renderHook?.listeners.has(editor)) throw unsupported();
  if (!renderHook) {
    const prototype = TuiMainScreen.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "render");
    if ((descriptor && !descriptor.configurable) || !Object.isExtensible(prototype)) throw unsupported();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
    const original = prototype.render;
    const listeners = new Map<Component, RenderListener>();
    const wrapped: typeof original = function (this: TuiMainScreen, width) {
      const editor = this.children[4];
      const listener = editor && listeners.get(editor);
      return listener ? listener(this, width, original) : original.call(this, width);
    };
    Object.defineProperty(prototype, "render", { configurable: true, writable: true, value: wrapped });
    renderHook = {
      listeners,
      restore() {
        if (prototype.render !== wrapped) return;
        if (descriptor) Object.defineProperty(prototype, "render", descriptor);
        else Reflect.deleteProperty(prototype, "render");
      },
    };
  }
  const hook = renderHook;
  hook.listeners.set(editor, listener);
  return () => {
    hook.listeners.delete(editor);
    if (hook.listeners.size === 0) {
      hook.restore();
      if (renderHook === hook) renderHook = undefined;
    }
  };
}

export function sidebarWidth(width: number): number {
  return width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;
}

function fullscreenEditor(tui: TUI, layoutRoot: unknown = "layoutRoot" in tui ? tui.layoutRoot : undefined): StackEntry {
  // pi 1.8 has no public layout-root getter; validate the whole native dock before editing it.
  if (!(layoutRoot instanceof VStack)) throw unsupported();
  const root = describe(layoutRoot);
  if (root?.type !== "vstack" || root.gap !== 0 || !isArray(root.entries) || root.entries.length !== 2) throw unsupported();
  const transcript = root.entries[0]?.component;
  const dock = root.entries[1]?.component;
  if (!(transcript instanceof ScrollView) || describe(transcript)?.component !== tui.children[0] || !(dock instanceof VStack)) {
    throw unsupported();
  }
  const node = describe(dock);
  if (node?.type !== "vstack" || node.gap !== 0 || !isArray(node.entries) || node.entries.length !== 6 ||
      node.entries.some((entry: unknown, index) => !entry || typeof entry !== "object" || !("component" in entry) || entry.component !== tui.children[index + 1])) throw unsupported();
  return node.entries.find((entry) => entry.component === tui.children[4])!;
}

function hasLeadingSpacer(container: Container, width: number): boolean {
  const first = container.children[0];
  return first instanceof Spacer && first.constructor === Spacer && first.render === Spacer.prototype.render &&
    first.render(width).length === 1;
}

/** compact the native dock and optionally reserve a sidebar beside it and the transcript. */
export function installCompactDock(tui: TUI, sidebar?: { component: Component; enabled(): boolean }): () => void {
  if (tui.children.length !== 7 || new Set(tui.children).size !== 7 ||
      !tui.children.every((child) => child instanceof Container)) throw unsupported();
  const children = [...tui.children];
  const above = children[3]!;
  if (above.render !== Container.prototype.render || above.handleMouse !== Container.prototype.handleMouse ||
      !Object.isExtensible(above)) throw unsupported();
  const mode: unknown = tui.mode;
  if (mode !== "regular" && mode !== "fullscreen") throw unsupported();
  const nativeRoot: unknown = "layoutRoot" in tui ? tui.layoutRoot : undefined;
  const editor = mode === "fullscreen" ? fullscreenEditor(tui, nativeRoot) : undefined;

  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with .call(); cleanup preserves the original descriptors.
  const { render, handleMouse } = above;
  const descriptors = {
    render: Object.getOwnPropertyDescriptor(above, "render"),
    handleMouse: Object.getOwnPropertyDescriptor(above, "handleMouse"),
  };
  if (Object.values(descriptors).some((descriptor) => descriptor && !descriptor.configurable)) throw unsupported();
  if (editor && !Object.getOwnPropertyDescriptor(editor, "minSize")?.writable) throw unsupported();
  const minSizes = new Map<StackEntry, PropertyDescriptor>();
  const compactEditor = (entry: StackEntry) => {
    const descriptor = Object.getOwnPropertyDescriptor(entry, "minSize");
    if (!descriptor?.writable) throw unsupported();
    if (!minSizes.has(entry)) minSizes.set(entry, descriptor);
    entry.minSize = 1;
  };
  let source: readonly string[] | undefined;
  let compact: readonly string[] = [];
  const wrappedRender: Container["render"] = function (width) {
    const lines = render.call(above, width);
    if (!hasLeadingSpacer(above, width)) return lines;
    if (lines !== source) {
      source = lines;
      compact = lines.slice(1);
    }
    return compact;
  };
  const wrappedMouse: Container["handleMouse"] = function (event) {
    if (event.y < 0 || event.y >= event.height) return;
    const offset = hasLeadingSpacer(above, event.width) ? 1 : 0;
    return handleMouse.call(above, { ...event, y: event.y + offset, height: event.height + offset });
  };
  const matches = (mounted: TUI) => mounted.children.length === 7 && children.every((child, index) => child === mounted.children[index]);
  const roots = new Map<TuiAltScreen, { native: Component; wrapper: HStack }>();
  let composition: {
    main: readonly string[]; side: readonly string[]; width: number; rows: number; lines: readonly string[];
  } | undefined;
  const unwatchRender = sidebar ? watchRender(children[4]!, (mounted, width, render) => {
    const size = matches(mounted) && sidebar.enabled() ? sidebarWidth(width) : 0;
    const main = render.call(mounted, width - size);
    if (!size) return main;
    const rows = mounted.terminal.rows;
    const side = sidebar.component.render(size);
    if (composition?.main === main && composition.side === side && composition.width === width && composition.rows === rows) {
      return composition.lines;
    }
    const lines = [...Array<string>(Math.max(0, rows - main.length)).fill(""), ...main];
    const start = Math.max(0, lines.length - rows);
    for (let row = 0; row < rows; row++) {
      lines[start + row] = compositeTuiLine(lines[start + row] ?? "", side[row] ?? "", width - size, size, width);
    }
    composition = { main, side, width, rows, lines };
    return lines;
  }) : () => {};
  let unwatchMount: () => void;
  try {
    unwatchMount = watchMount(children[4]!, (mounted, root) => {
      if (!matches(mounted)) return root;
      const previous = roots.get(mounted);
      const native = root === previous?.wrapper ? previous.native : root;
      compactEditor(fullscreenEditor(mounted, native));
      if (!sidebar) return native;
      if (native === previous?.native) return previous.wrapper;
      const wrapper = new HStack([
        { component: native, basis: 0, grow: 1, minSize: 1 },
        { component: sidebar.component, shrink: 0, visible: () => sidebar.enabled() && sidebarWidth(mounted.terminal.columns) > 0 },
      ]);
      // Stack copies entry options; put the live numeric basis on its layout metadata.
      Object.defineProperty(describe(wrapper)!.entries![1]!, "basis", {
        configurable: true, enumerable: true, get: () => sidebarWidth(mounted.terminal.columns),
      });
      roots.set(mounted, { native, wrapper });
      return wrapper;
    });
  } catch (error) {
    unwatchRender();
    throw error;
  }
  Object.defineProperties(above, {
    render: { configurable: true, enumerable: true, writable: true, value: wrappedRender },
    handleMouse: { configurable: true, enumerable: true, writable: true, value: wrappedMouse },
  });
  if (editor) compactEditor(editor);
  if (sidebar && isViewportTUI(tui) && nativeRoot instanceof VStack) tui.setLayoutRoot(nativeRoot);
  tui.requestRender();

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    unwatchMount();
    unwatchRender();
    for (const [mounted, { native, wrapper }] of roots) {
      if (Reflect.get(mounted, "layoutRoot") === wrapper) mounted.setLayoutRoot(native);
    }
    roots.clear();
    composition = undefined;
    for (const key of ["render", "handleMouse"] as const) {
      if (above[key] !== (key === "render" ? wrappedRender : wrappedMouse)) continue;
      const descriptor = descriptors[key];
      if (descriptor) Object.defineProperty(above, key, descriptor);
      else Reflect.deleteProperty(above, key);
    }
    for (const [entry, descriptor] of minSizes) Object.defineProperty(entry, "minSize", descriptor);
    minSizes.clear();
    tui.requestRender();
  };
}
