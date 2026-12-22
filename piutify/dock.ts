import {compositeTuiLine, HStack, isViewportTUI, type Component, type StackEntry, type TUI, type TuiAltScreen} from "@earendil-works/pi-tui";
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
import {attempt, bestEffort, bestEfforts, columns} from "./support.ts";

const unsupported = () => new Error("piutify: unsupported native input dock layout");

export const sidebarWidth = (width: number): number => width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;

interface MountedRoot { native: Component; wrapper: HStack }

/** compact the native dock and optionally reserve a sidebar beside it and the transcript. */
interface CompactSidebar { component: Component; enabled(): boolean }

export function installCompactDock(tui: TUI, sidebar?: CompactSidebar): () => void {
  const host = dockHost(tui);
  const mode = dockMode(tui);
  if (!host || !mode) throw unsupported();
  const { children, above, editor: editorContainer } = host;
  const nativeRoot: unknown = layoutRoot(tui);
  const editor = mode === "fullscreen" ? dockEditorEntry(tui, nativeRoot) : undefined;
  if (mode === "fullscreen" && (!editor || !layoutEntryCompressible(editor))) throw unsupported();
  const minSizes = new Map<StackEntry, () => void>();
  const compactEditor = (entry: StackEntry) => {
    if (minSizes.has(entry)) return;
    const restore = compressLayoutEntry(entry);
    if (!restore) throw unsupported();
    minSizes.set(entry, restore);
  };
  const state: { source?: readonly string[]; compact: readonly string[] } = { compact: [] };
  interface CompositeCache {
    main: readonly string[];
    side: readonly string[];
    width: number;
    rows: number;
    size: number;
    start: number;
    baseRows: readonly string[];
    lines: readonly string[];
  }
  let cache: CompositeCache | undefined;
  const roots = new WeakMap<TuiAltScreen, MountedRoot>();
  const mountedRefs = new Set<WeakRef<TuiAltScreen>>();
  const pruneMounted = () => {
    for (const ref of mountedRefs) if (!ref.deref()) mountedRefs.delete(ref);
  };
  const matches = (mounted: TUI) => mounted.children.length === children.length && children.every((child, index) => child === mounted.children[index]);

  const unwatchRender = sidebar ? watchDockRender(editorContainer, (mounted, width, render) => {
    try {
      const size = matches(mounted) && sidebar.enabled() ? sidebarWidth(width) : 0;
      const main = render.call(mounted, width - size);
      if (!size) return main;
      const rows = Number.isFinite(mounted.terminal.rows) ? columns(mounted.terminal.rows) : main.length;
      const side = sidebar.component.render(size);
      if (cache && cache.main === main && cache.side === side && cache.width === width && cache.rows === rows && cache.size === size) return cache.lines;
      const start = Math.max(0, Math.max(rows, main.length) - rows);
      const previous = cache && cache.width === width && cache.size === size ? cache : undefined;
      if (previous && previous.main === main && previous.rows === rows && previous.start === start) {
        const lines = [...previous.lines];
        let changed = false;
        for (let row = 0; row < rows; row++) {
          const sideLine = side[row] ?? "";
          if ((previous.side[row] ?? "") === sideLine) continue;
          lines[start + row] = compositeTuiLine(previous.baseRows[row] ?? "", sideLine, width - size, size, width);
          changed = true;
        }
        if (!changed) {
          const next = { ...previous, side };
          cache = next;
          return next.lines;
        }
        cache = { main, side, width, rows, size, start, baseRows: previous.baseRows, lines };
        return lines;
      }
      const lines = [...Array<string>(Math.max(0, rows - main.length)).fill(""), ...main];
      const baseRows = new Array<string>(rows);
      for (let row = 0; row < rows; row++) {
        const index = start + row;
        const base = lines[index] ?? "";
        const sideLine = side[row] ?? "";
        baseRows[row] = base;
        const previousRow = previous ? index - previous.start : -1;
        const prior = previous && previousRow >= 0 && previousRow < previous.rows
          && index < previous.lines.length && previous.baseRows[previousRow] === base
          && (previous.side[previousRow] ?? "") === sideLine ? previous.lines[index] : undefined;
        lines[index] = prior !== undefined ? prior : compositeTuiLine(base, sideLine, width - size, size, width);
      }
      cache = { main, side, width, rows, size, start, baseRows, lines };
      return lines;
    } catch {
      cache = undefined;
      return attempt(() => render.call(mounted, width), []);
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
      let viewportWidth = 0;
      const wrapper = new HStack([{ component: native, basis: 0, grow: 1, minSize: 1 },
        { component: sidebar.component, shrink: 0, visible: (viewport: { width: number }) => {
          viewportWidth = columns(viewport.width);
          return sidebar.enabled() && sidebarWidth(viewportWidth) > 0;
        } }]);
      // Stack copies entry options; put the live numeric basis on its layout metadata.
      bindLayoutEntryBasis(wrapper, 1, () => sidebarWidth(viewportWidth));
      const hadRoot = roots.has(mounted);
      roots.set(mounted, { native, wrapper });
      if (!hadRoot) {
        pruneMounted();
        mountedRefs.add(new WeakRef(mounted));
      }
      return wrapper;
    });
  } catch (error) {
    bestEffort(unwatchRender);
    throw error;
  }

  const restoreRoots = (): void => {
    for (const ref of mountedRefs) {
      const mounted = ref.deref();
      const root = mounted && roots.get(mounted);
      if (!mounted || !root) continue;
      bestEffort(() => layoutRoot(mounted) === root.wrapper ? mounted.setLayoutRoot(root.native) : undefined);
    }
    mountedRefs.clear();
  };
  let restoreAbove: (() => void) | undefined;
  try {
    restoreAbove = patchComponentMethods(above, {
      render: (render) => (width) => {
        const lines = render.call(above, width);
        return attempt(() => {
          if (!hasLeadingSpacer(above, width)) return lines;
          if (lines !== state.source) Object.assign(state, { source: lines, compact: lines.slice(1) });
          return state.compact;
        }, lines);
      },
      handleMouse: (handleMouse) => (event) => {
        try {
          if (event.y < 0 || event.y >= event.height) return undefined;
          const offset = hasLeadingSpacer(above, event.width) ? 1 : 0;
          return handleMouse.call(above, { ...event, y: event.y + offset, height: event.height + offset });
        } catch {
          return attempt(() => handleMouse.call(above, event), undefined);
        }
      },
    }, unsupported);
    if (editor) compactEditor(editor);
    if (sidebar && isViewportTUI(tui) && isStackRoot(nativeRoot)) tui.setLayoutRoot(nativeRoot);
  } catch (error) {
    bestEffort(unwatchMount);
    bestEffort(unwatchRender);
    restoreRoots();
    cache = undefined;
    bestEffort(() => restoreAbove?.());
    bestEfforts([...minSizes.values()]);
    minSizes.clear();
    throw error;
  }
  bestEffort(() => tui.requestRender()); // a stopped renderer cannot block installation cleanup.
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    bestEffort(unwatchMount); // keep releasing the remaining seams.
    bestEffort(unwatchRender); // keep releasing the remaining seams.
    restoreRoots();
    cache = undefined;
    bestEffort(restoreAbove); // keep releasing the remaining seams.
    bestEfforts([...minSizes.values()]); // keep restoring the remaining layout entries.
    minSizes.clear();
    bestEffort(() => tui.requestRender()); // the renderer may already be stopped.
  };
}
