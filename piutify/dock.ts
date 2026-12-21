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
} from "../host.ts";

const unsupported = () => new Error("piutify: unsupported native input dock layout");

export function sidebarWidth(width: number): number {
  return width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;
}

/** compact the native dock and optionally reserve a sidebar beside it and the transcript. */
export function installCompactDock(tui: TUI, sidebar?: { component: Component; enabled(): boolean }): () => void {
  const host = dockHost(tui);
  if (!host) throw unsupported();
  const { children, above, editor: editorContainer } = host;
  const mode = dockMode(tui);
  if (!mode) throw unsupported();
  const nativeRoot: unknown = layoutRoot(tui);
  const editor = mode === "fullscreen" ? dockEditorEntry(tui, nativeRoot) : undefined;
  if (mode === "fullscreen" && (!editor || !layoutEntryCompressible(editor))) throw unsupported();

  const minSizes = new Map<StackEntry, () => void>();
  const compactEditor = (entry: StackEntry) => {
    const restore = compressLayoutEntry(entry);
    if (!restore) throw unsupported();
    if (!minSizes.has(entry)) minSizes.set(entry, restore);
  };
  let source: readonly string[] | undefined;
  let compact: readonly string[] = [];
  const matches = (mounted: TUI) => mounted.children.length === children.length
    && children.every((child, index) => child === mounted.children[index]);
  const roots = new Map<TuiAltScreen, { native: Component; wrapper: HStack }>();
  let composition: {
    main: readonly string[]; side: readonly string[]; width: number; rows: number; lines: readonly string[];
  } | undefined;
  const unwatchRender = sidebar ? watchDockRender(editorContainer, (mounted, width, render) => {
    try {
      const size = matches(mounted) && sidebar.enabled() ? sidebarWidth(width) : 0;
      const main = render.call(mounted, width - size);
      if (!size) return main;
      const rawRows = mounted.terminal.rows;
      const rows = Number.isFinite(rawRows) ? Math.max(0, Math.floor(rawRows)) : main.length;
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
    } catch {
      composition = undefined;
      try { return render.call(mounted, width); } catch { return []; }
    }
  }) : () => {};
  let unwatchMount: () => void;
  try {
    unwatchMount = watchDockMount(editorContainer, (mounted, root) => {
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
      try {
        if (!hasLeadingSpacer(above, width)) return lines;
        if (lines !== source) {
          source = lines;
          compact = lines.slice(1);
        }
        return compact;
      } catch { return lines; }
    },
    handleMouse: (handleMouse) => (event) => {
      try {
        if (event.y < 0 || event.y >= event.height) return;
        const offset = hasLeadingSpacer(above, event.width) ? 1 : 0;
        return handleMouse.call(above, { ...event, y: event.y + offset, height: event.height + offset });
      } catch {
        try { return handleMouse.call(above, event); } catch { return undefined; }
      }
    },
  }, unsupported);
  if (editor) compactEditor(editor);
  if (sidebar && isViewportTUI(tui) && isStackRoot(nativeRoot)) tui.setLayoutRoot(nativeRoot);
  try { tui.requestRender(); } catch { /* a stopped renderer cannot block installation cleanup. */ }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try { unwatchMount(); } catch { /* keep releasing the remaining seams. */ }
    try { unwatchRender(); } catch { /* keep releasing the remaining seams. */ }
    for (const [mounted, { native, wrapper }] of roots) {
      try {
        if (layoutRoot(mounted) === wrapper) mounted.setLayoutRoot(native);
      } catch { /* continue restoring other mounted roots. */ }
    }
    roots.clear();
    composition = undefined;
    try { restoreAbove(); } catch { /* keep releasing the remaining seams. */ }
    for (const restore of minSizes.values()) {
      try { restore(); } catch { /* keep restoring the remaining layout entries. */ }
    }
    minSizes.clear();
    try { tui.requestRender(); } catch { /* the renderer may already be stopped. */ }
  };
}
