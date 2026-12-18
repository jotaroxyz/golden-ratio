import { compositeTuiLine, HStack, isViewportTUI, type Component, type StackEntry, type TUI, type TuiAltScreen } from "@earendil-works/pi-tui";
import {
  bindLayoutEntryBasis,
  compressLayoutEntry,
  dockEditorEntry,
  dockHost,
  dockMode,
  hasLeadingSpacer,
  isStackRoot,
  layoutEntryCompressible,
  layoutRoot,
  patchComponentMethods,
  watchDockMount,
  watchDockRender,
  EDITOR_CHILD,
  TUI_CHILD_COUNT,
} from "../host.ts";

const unsupported = () => new Error("piutify: unsupported native input dock layout");

export function sidebarWidth(width: number): number {
  return width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;
}

/** compact the native dock and optionally reserve a sidebar beside it and the transcript. */
export function installCompactDock(tui: TUI, sidebar?: { component: Component; enabled(): boolean }): () => void {
  const host = dockHost(tui);
  if (!host) throw unsupported();
  const { children, above } = host;
  const mode = dockMode(tui);
  if (!mode) throw unsupported();
  const nativeRoot: unknown = layoutRoot(tui);
  const editor = mode === "fullscreen" ? dockEditorEntry(tui, nativeRoot) : undefined;
  if (mode === "fullscreen" && !editor) throw unsupported();
  if (editor && !layoutEntryCompressible(editor)) throw unsupported();

  const minSizes = new Map<StackEntry, () => void>();
  const compactEditor = (entry: StackEntry) => {
    const restore = compressLayoutEntry(entry);
    if (!restore) throw unsupported();
    if (!minSizes.has(entry)) minSizes.set(entry, restore);
  };
  let source: readonly string[] | undefined;
  let compact: readonly string[] = [];
  const matches = (mounted: TUI) => mounted.children.length === TUI_CHILD_COUNT && children.every((child, index) => child === mounted.children[index]);
  const roots = new Map<TuiAltScreen, { native: Component; wrapper: HStack }>();
  let composition: {
    main: readonly string[]; side: readonly string[]; width: number; rows: number; lines: readonly string[];
  } | undefined;
  const unwatchRender = sidebar ? watchDockRender(children[EDITOR_CHILD]!, (mounted, width, render) => {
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
    unwatchMount = watchDockMount(children[EDITOR_CHILD]!, (mounted, root) => {
      if (!matches(mounted)) return root;
      const previous = roots.get(mounted);
      const native = root === previous?.wrapper ? previous.native : root;
      const entry = dockEditorEntry(mounted, native);
      if (!entry) throw unsupported();
      compactEditor(entry);
      if (!sidebar) return native;
      if (native === previous?.native) return previous.wrapper;
      const wrapper = new HStack([
        { component: native, basis: 0, grow: 1, minSize: 1 },
        { component: sidebar.component, shrink: 0, visible: () => sidebar.enabled() && sidebarWidth(mounted.terminal.columns) > 0 },
      ]);
      // Stack copies entry options; put the live numeric basis on its layout metadata.
      bindLayoutEntryBasis(wrapper, 1, () => sidebarWidth(mounted.terminal.columns));
      roots.set(mounted, { native, wrapper });
      return wrapper;
    });
  } catch (error) {
    unwatchRender();
    throw error;
  }
  const restoreAbove = patchComponentMethods(above, {
    render: (render) => (width) => {
      const lines = render.call(above, width);
      if (!hasLeadingSpacer(above, width)) return lines;
      if (lines !== source) {
        source = lines;
        compact = lines.slice(1);
      }
      return compact;
    },
    handleMouse: (handleMouse) => (event) => {
      if (event.y < 0 || event.y >= event.height) return;
      const offset = hasLeadingSpacer(above, event.width) ? 1 : 0;
      return handleMouse.call(above, { ...event, y: event.y + offset, height: event.height + offset });
    },
  }, unsupported);
  if (editor) compactEditor(editor);
  if (sidebar && isViewportTUI(tui) && isStackRoot(nativeRoot)) tui.setLayoutRoot(nativeRoot);
  tui.requestRender();

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    unwatchMount();
    unwatchRender();
    for (const [mounted, { native, wrapper }] of roots) {
      if (layoutRoot(mounted) === wrapper) mounted.setLayoutRoot(native);
    }
    roots.clear();
    composition = undefined;
    restoreAbove();
    for (const restore of minSizes.values()) restore();
    minSizes.clear();
    tui.requestRender();
  };
}
