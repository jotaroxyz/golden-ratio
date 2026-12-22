import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MockTerminal } from "../tests/mock-terminal.ts";
import {
  Container, HStack, Spacer, Text, TuiAltScreen, TuiMainScreen, VStack, sliceByColumn, stripTerminalSequences, visibleWidth,
  type Component, type StackEntry, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { createInteractiveTuiReference, InteractiveMode } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";
import { getEditorTheme, initTheme, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { installCompactDock, sidebarWidth } from "./dock.ts";
import { PiutifyEditor } from "./editor.ts";
import { PiutifySidebar, type SidebarAction } from "./sidebar.ts";

initTheme("dark");
const layoutNode = Symbol.for("@earendil-works/pi-tui/layout-node");
const entries = (component: Component): StackEntry[] => Reflect.get(component, layoutNode).call(component).entries;
const renderWidgets = Reflect.get(InteractiveMode.prototype, "renderWidgetContainer") as (
  container: Container, widgets: Map<string, Component>, spacerWhenEmpty: boolean, leadingSpacer: boolean,
) => void;
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

function host(t: TestContext, mode: "fullscreen" | "regular" = "fullscreen", columns = 80) {
  const terminal = new MockTerminal();
  terminal.columns = columns;
  const tui = mode === "fullscreen" ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
  const document = new Container();
  document.addChild(new Text(Array.from({ length: 40 }, (_, i) => `message ${i}`).join("\n"), 0, 0));
  const pendingMessages = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  const editor = new Container();
  const widgetsBelow = new Container();
  const footer = new Container();
  const widgets = new Map<string, Component>();
  renderWidgets(widgetsAbove, widgets, true, true);
  const input = new PiutifyEditor(tui, getEditorTheme(), KeybindingsManager.create(), () => theme);
  editor.addChild(input);
  footer.addChild(new Text("metadata", 0, 0));
  const viewport = createChatViewport({ document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer });
  const children: [Container, Container, Container, Container, Container, Container, Container] = [document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer];
  for (const child of children) tui.addChild(child);
  if (tui instanceof TuiAltScreen) tui.setLayoutRoot(viewport.root);
  tui.setFocus(input);
  tui.start();
  t.after(() => tui.stop());
  const frame = () => {
    tui.renderNow();
    return plain(tui instanceof TuiAltScreen ? tui.getScreenLines() : tui.captureRenderState().previousLines);
  };
  const dock = entries(viewport.root)[1]!.component;
  return {
    tui, terminal, viewport, dock, children, document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer,
    input, widgets, frame,
    updateWidgets() { renderWidgets(widgetsAbove, widgets, true, true); tui.requestRender(); },
    tail() {
      const lines = frame();
      const lastMessage = lines.findLastIndex((line) => line.startsWith("message "));
      assert.ok(lastMessage >= 0, "the native transcript remains visible");
      return lines.slice(lastMessage + 1);
    },
  };
}

for (const mode of ["fullscreen", "regular"] as const) {
  test(`${mode}: native viewport has exactly one prompt row and one footer row, then restores`, (t) => {
    const h = host(t, mode);
    const original = h.tail();
    assert.deepEqual(original, mode === "fullscreen" ? ["", ">", "", "", "metadata"] : ["", ">", "metadata"]);
    const dockEntries = entries(h.dock);
    const before = dockEntries.map((entry) => ({ ...entry }));
    const editorEntry = dockEntries.find((entry) => entry.component === h.editor)!;
    const render = h.widgetsAbove.render;
    const mouse = h.widgetsAbove.handleMouse;
    const nativeSpacer = h.widgetsAbove.children[0];
    const restore = installCompactDock(h.tui);
    t.after(restore);
    for (const [width, height] of [[80, 16], [40, 12], [120, 24]] as const) {
      h.terminal.columns = width;
      h.terminal.rows = height;
      h.terminal.resize();
      assert.deepEqual(h.tail(), [">", "metadata"], "no widget spacer or editor padding remains");
      if (h.tui instanceof TuiAltScreen) assert.equal(h.frame().length, height);
    }
    assert.equal(editorEntry.minSize, mode === "fullscreen" ? 1 : 3);
    assert.deepEqual(dockEntries.map((entry) => ({ ...entry, minSize: before[dockEntries.indexOf(entry)]!.minSize })), before);
    assert.deepEqual(h.tui.children, h.children);
    assert.equal(h.widgetsAbove.children[0], nativeSpacer);
    assert.deepEqual(h.widgetsAbove.render(80), []);
    assert.ok(h.terminal.writes.length > 0, "the real TUI wrote terminal frames");
    if (h.tui instanceof TuiAltScreen) assert.equal(Reflect.get(h.tui, "layoutRoot"), h.viewport.root);
    restore();
    restore();
    assert.deepEqual(h.tail(), original);
    assert.deepEqual(entries(h.dock), before);
    assert.equal(h.widgetsAbove.render, render);
    assert.equal(h.widgetsAbove.handleMouse, mouse);
    assert.equal(Object.hasOwn(h.widgetsAbove, "render"), false);
    assert.equal(Object.hasOwn(h.widgetsAbove, "handleMouse"), false);
  });

  test(`${mode}: live native widgets retain content, callbacks and cached output while the editor grows`, (t) => {
    const h = host(t, mode);
    const restore = installCompactDock(h.tui);
    t.after(restore);
    const events: TuiMouseEvent[] = [];
    const widget = Object.assign(new Text("widget\n\nvalue", 0, 0), {
      handleMouse(event: TuiMouseEvent) { events.push(event); return { handled: true, capture: event.type === "press" }; },
    });
    const callback = widget.handleMouse;
    h.widgets.set("intentional space", new Spacer(1));
    h.widgets.set("live", widget);
    h.updateWidgets();
    h.input.setText("first\nsecond");
    h.pendingMessages.addChild(new Text("pending", 0, 0));
    h.status.addChild(new Text("working", 0, 0));
    h.widgetsBelow.addChild(new Text("below", 0, 0));
    assert.deepEqual(h.tail(), ["pending", "working", "", "widget", "", "value", "| first", "> second", "below", "metadata"]);
    const cached = h.widgetsAbove.render(80);
    const saved = [...cached];
    assert.equal(h.widgetsAbove.render(80), cached);
    const original = Container.prototype.render.call(h.widgetsAbove, 80);
    assert.deepEqual(plain(original), ["", "", "widget", "", "value"]);
    assert.deepEqual(cached, saved, "the native cached array is never spliced or shifted");

    const localEvent: TuiMouseEvent = {
      type: "click", button: "left", x: 2, y: 1, screenX: 2, screenY: 8,
      width: 80, height: 4, shift: false, alt: false, ctrl: false,
    };
    const dispatched = h.widgetsAbove.handleMouse(localEvent);
    assert.equal(dispatched?.handled, true);
    assert.equal(events.at(-1)?.y, 0);
    assert.equal(events.at(-1)?.height, 3);
    assert.equal(events.at(-1)?.screenY, 8);
    assert.deepEqual(localEvent, { ...localEvent, y: 1, height: 4 }, "caller coordinates remain unchanged");
    if (h.tui instanceof TuiAltScreen) {
      const row = h.frame().indexOf("widget") + 1;
      h.terminal.input(`\x1b[<0;3;${row}M`);
      h.terminal.input(`\x1b[<32;4;${row + 1}M`);
      h.terminal.input(`\x1b[<0;4;${row + 1}m`);
      assert.deepEqual(events.slice(-3).map(({ type, y }) => [type, y]), [["press", 0], ["drag", 1], ["release", 1]]);
    }
    widget.setText("updated");
    h.widgetsAbove.invalidate();
    assert.deepEqual(plain(h.widgetsAbove.render(40)), ["", "updated"]);
    assert.deepEqual(cached, saved);
    assert.equal(widget.handleMouse, callback);
    const widgetChildren = [...h.widgetsAbove.children];
    restore();
    assert.deepEqual(h.widgetsAbove.children, widgetChildren, "cleanup keeps current widgets alive");
    assert.deepEqual(plain(h.widgetsAbove.render(80)), ["", "", "updated"]);
    assert.equal(widget.handleMouse, callback);
  });
}

test("fullscreen: native scrolling, mouse editor input and custom editor expansion stay functional", (t) => {
  const h = host(t);
  assert.ok(h.tui instanceof TuiAltScreen);
  const restore = installCompactDock(h.tui);
  t.after(restore);
  h.frame();
  h.tui.scrollToTop();
  assert.match(h.frame()[0]!, /^message 0/);
  assert.equal<number>(h.tui.viewportTop, 0);
  h.tui.scrollToBottom();
  h.frame();
  h.terminal.input("\x1b[<64;2;2M");
  h.frame();
  assert.ok(h.tui.viewportTop > 0);
  assert.equal(h.tui.isFollowingOutput, false, "wheel events still reach the native ScrollView");
  assert.equal(entries(h.viewport.root)[0]!.component, h.viewport.transcript);
  h.tui.scrollToBottom();
  h.input.setText("hello\nworld");
  const screen = h.frame();
  const promptRow = screen.findIndex((line) => line === "| hello") + 1;
  h.terminal.input(`\x1b[<0;3;${promptRow}M`);
  h.terminal.input(`\x1b[<0;3;${promptRow}m`);
  h.terminal.input("X");
  assert.equal(h.input.getText(), "Xhello\nworld");
  assert.deepEqual(h.tail(), ["> Xhello", "| world", "metadata"]);
  h.editor.clear();
  const custom = new Text("custom\nchoice 1\nchoice 2\nchoice 3\nchoice 4", 0, 0);
  h.editor.addChild(custom);
  assert.deepEqual(h.tail(), ["custom", "choice 1", "choice 2", "choice 3", "choice 4", "metadata"]);
  custom.setText("custom");
  assert.deepEqual(h.tail(), ["custom", "metadata"]);
  h.editor.clear();
  h.editor.addChild(h.input);
  h.terminal.rows = 24;
  h.terminal.resize();
  h.input.setText(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
  const expanded = h.tail();
  assert.equal(expanded.length, 8, "seven editor content rows plus one footer");
  assert.match(expanded.at(-2)!, /line 29/);
});

test("regular: native widget rebuilds remove only their leading spacer", (t) => {
  const h = host(t, "regular");
  const restore = installCompactDock(h.tui);
  t.after(restore);
  for (const label of ["first", "replacement"]) {
    h.widgets.set("live", new Text(`\n${label}`, 0, 0));
    h.updateWidgets();
    assert.deepEqual(h.tail(), ["", label, ">", "metadata"], "a real widget's leading blank is retained");
  }
  h.widgets.clear();
  h.updateWidgets();
  assert.deepEqual(h.tail(), [">", "metadata"]);
  h.widgetsAbove.clear();
  h.widgetsAbove.addChild(new Text("\nno native spacer", 0, 0));
  assert.deepEqual(h.tail(), ["", "no native spacer", ">", "metadata"]);
  restore();
  assert.deepEqual(h.tail(), ["", "no native spacer", ">", "metadata"]);
});

test("fullscreen: metadata locates the editor and all other entry options survive", (t) => {
  const h = host(t);
  const editorEntry = entries(h.dock).find((entry) => entry.component === h.editor)!;
  Object.assign(editorEntry, { basis: "auto", grow: 0, shrink: 2, maxSize: 9, visible: () => true });
  const original = { ...editorEntry };
  const dockNode = Reflect.get(h.dock, layoutNode).call(h.dock);
  // use the symbol API even when private entries are inaccessible.
  const dock = new Proxy(h.dock, {
    get(target, key) {
      if (key === "entries") throw new Error("private entries accessed");
      if (key === layoutNode) return () => dockNode;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  entries(h.viewport.root)[1]!.component = dock;
  const restore = installCompactDock(h.tui);
  t.after(restore);
  assert.deepEqual(editorEntry, { ...original, minSize: 1 });
  assert.deepEqual(h.tail(), [">", "metadata"]);
  restore();
  assert.deepEqual(editorEntry, original);
});

test("unknown hosts fail before mutating the widget container or unrelated roots", (t) => {
  const h = host(t);
  assert.ok(h.tui instanceof TuiAltScreen);
  const render = h.widgetsAbove.render;
  const mouse = h.widgetsAbove.handleMouse;
  const nativeDock = entries(h.dock).map((entry) => ({ ...entry }));
  for (const root of [
    undefined,
    new VStack([h.document, h.editor]),
    new VStack([h.viewport.transcript, new VStack([h.editor])]),
    new VStack([h.viewport.transcript, h.dock], { gap: 1 }),
  ]) {
    h.tui.setLayoutRoot(root);
    assert.throws(() => installCompactDock(h.tui), /unsupported native .* dock layout/);
    assert.equal(Reflect.get(h.tui, "layoutRoot"), root);
    assert.equal(h.widgetsAbove.render, render);
    assert.equal(h.widgetsAbove.handleMouse, mouse);
    assert.deepEqual(entries(h.dock), nativeDock);
  }
  h.tui.setLayoutRoot(h.viewport.root);
  const editorEntry = entries(h.dock).find((entry) => entry.component === h.editor)!;
  const editor = editorEntry.component;
  editorEntry.component = new Container();
  assert.throws(() => installCompactDock(h.tui), /unsupported native .* dock layout/);
  assert.equal(h.widgetsAbove.render, render);
  editorEntry.component = editor;
  Object.defineProperty(editorEntry, "minSize", { writable: false });
  assert.throws(() => installCompactDock(h.tui), /unsupported native .* dock layout/);
  assert.equal(h.widgetsAbove.render, render);
  assert.equal(h.widgetsAbove.handleMouse, mouse);
  assert.deepEqual(entries(h.dock), nativeDock);
  Object.defineProperty(editorEntry, "minSize", { writable: true });
  h.widgetsAbove.clear();
  h.widgetsAbove.addChild(new Text("real widget", 0, 0));
  const restore = installCompactDock(h.tui);
  t.after(restore);
  assert.deepEqual(plain(h.widgetsAbove.render(80)), ["real widget"], "an absent spacer never consumes widget content");
});

test("failed fullscreen installation rolls back watchers, methods, roots and compression", (t) => {
  const h = host(t);
  assert.ok(h.tui instanceof TuiAltScreen);
  const originalHook = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
  const editorEntry = entries(h.dock).find((entry) => entry.component === h.editor)!;
  const descriptor = Object.getOwnPropertyDescriptor(editorEntry, "minSize");
  const render = h.widgetsAbove.render;
  const mouse = h.widgetsAbove.handleMouse;
  const setLayoutRoot = h.tui.setLayoutRoot;
  let failed = false;
  h.tui.setLayoutRoot = function (root) {
    const result = setLayoutRoot.call(this, root);
    if (!failed) {
      failed = true;
      throw new Error("layout mount failed");
    }
    return result;
  };
  const sidebar = { component: new Text("side", 0, 0), enabled: () => true };
  assert.throws(() => installCompactDock(h.tui, sidebar), /layout mount failed/);
  assert.ok(failed);
  assert.equal(Reflect.get(h.tui, "layoutRoot"), h.viewport.root);
  assert.equal(h.widgetsAbove.render, render);
  assert.equal(h.widgetsAbove.handleMouse, mouse);
  assert.equal(Object.hasOwn(h.widgetsAbove, "render"), false);
  assert.equal(Object.hasOwn(h.widgetsAbove, "handleMouse"), false);
  assert.deepEqual(Object.getOwnPropertyDescriptor(editorEntry, "minSize"), descriptor);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), originalHook);
  h.tui.setLayoutRoot = setLayoutRoot;
  assert.deepEqual(h.tail(), ["", ">", "", "", "metadata"]);
});

test("native switchTuiMode keeps the compact dock, root, caret and scroll across renderer replacements", (t) => {
  const h = host(t, "regular");
  const mode = {
    renderer: h.tui,
    fullscreenLayoutRoot: h.viewport.root,
    options: { tuiMode: "regular" },
    settingsManager: { getFullscreenCopyOnSelect: () => true, getFullscreenWheelScrollLines: () => 1 },
    themeController: { rebindTui() {} },
    extensionTerminalInputSubscriptions: new Set(),
    mountInteractiveTui: Reflect.get(InteractiveMode.prototype, "mountInteractiveTui"),
    rebindExtensionTerminalInputListeners: Reflect.get(InteractiveMode.prototype, "rebindExtensionTerminalInputListeners"),
  };
  const switchMode = Reflect.get(InteractiveMode.prototype, "switchTuiMode") as (
    this: typeof mode, next: "regular" | "fullscreen", restoreProgress: boolean,
  ) => boolean;
  const reference = createInteractiveTuiReference(() => mode.renderer);
  const originalHook = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
  const editor = entries(h.dock).find((entry) => entry.component === h.editor)!;
  const minSize = Object.getOwnPropertyDescriptor(editor, "minSize");
  const restore = installCompactDock(reference);
  t.after(() => { restore(); mode.renderer.stop(); });
  const hook = TuiAltScreen.prototype.setLayoutRoot;
  assert.notEqual(hook, originalHook!.value);
  const frame = () => {
    const renderer = mode.renderer;
    renderer.renderNow();
    return plain(renderer instanceof TuiAltScreen ? renderer.getScreenLines() : renderer.captureRenderState().previousLines);
  };
  const tail = () => {
    const lines = frame();
    const lastMessage = lines.findLastIndex((line) => line.startsWith("message "));
    assert.ok(lastMessage >= 0);
    return lines.slice(lastMessage + 1);
  };
  assert.deepEqual(tail(), [">", "metadata"]);
  for (let cycle = 0; cycle < 2; cycle++) {
    assert.equal(switchMode.call(mode, "fullscreen", false), true);
    assert.ok(mode.renderer instanceof TuiAltScreen);
    assert.equal(Reflect.get(mode.renderer, "layoutRoot"), h.viewport.root);
    assert.equal(entries(h.viewport.root)[0]!.component, h.viewport.transcript);
    assert.deepEqual(tail(), [">", "metadata"]);
    assert.equal(TuiAltScreen.prototype.setLayoutRoot, hook, "mode switches reuse one mount hook");
    assert.equal(switchMode.call(mode, "regular", false), true);
    assert.deepEqual(tail(), [">", "metadata"]);
  }
  assert.equal(switchMode.call(mode, "fullscreen", false), true);
  assert.ok(mode.renderer instanceof TuiAltScreen);
  h.input.setText("hello");
  h.terminal.input("\x1b[D");
  const caret = h.input.getCursor();
  mode.renderer.scrollToTop();
  frame();
  mode.renderer.scrollBy(4);
  frame();
  const scrollTop = h.viewport.transcript.scrollTop;
  assert.ok(scrollTop > 0);
  assert.equal(switchMode.call(mode, "regular", false), true);
  frame();
  assert.equal(switchMode.call(mode, "fullscreen", false), true);
  assert.ok(mode.renderer instanceof TuiAltScreen);
  frame();
  assert.equal(Reflect.get(mode.renderer, "layoutRoot"), h.viewport.root);
  assert.equal(mode.renderer.viewportTop, scrollTop);
  assert.equal(mode.renderer.getFocusedComponent(), h.input);
  assert.deepEqual(h.input.getCursor(), caret);
  h.terminal.input("X");
  assert.equal(h.input.getText(), "hellXo");
  assert.deepEqual(tail(), ["> hellXo", "metadata"]);
  h.input.setText("");
  restore();
  assert.deepEqual(Object.getOwnPropertyDescriptor(editor, "minSize"), minSize);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), originalHook);
  assert.deepEqual(tail(), ["", ">", "", "", "metadata"]);
  assert.equal(switchMode.call(mode, "regular", false), true);
  assert.equal(switchMode.call(mode, "fullscreen", false), true);
  assert.deepEqual(tail(), ["", ">", "", "", "metadata"], "cleanup also removes remount adaptation");
});

test("native remount hook scopes sessions, shares one patch and restores every touched root", (t) => {
  const h = host(t, "regular");
  const other = host(t);
  const originalHook = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
  const restore = installCompactDock(h.tui);
  t.after(restore);
  const hook = TuiAltScreen.prototype.setLayoutRoot;
  const restoreOther = installCompactDock(other.tui);
  t.after(restoreOther);
  assert.equal(TuiAltScreen.prototype.setLayoutRoot, hook, "concurrent sessions share one patch");
  const otherEditor = entries(other.dock).find((entry) => entry.component === other.editor)!;
  assert.equal(otherEditor.minSize, 1);

  const viewportFor = (children: typeof h.children) => createChatViewport({
    document: children[0], pendingMessages: children[1], status: children[2], widgetsAbove: children[3],
    editor: children[4], widgetsBelow: children[5], footer: children[6],
  });
  const replacement = viewportFor(h.children);
  const originalEditor = entries(h.dock).find((entry) => entry.component === h.editor)!;
  const replacementEditor = entries(entries(replacement.root)[1]!.component).find((entry) => entry.component === h.editor)!;
  const descriptors = [originalEditor, replacementEditor].map((entry) => Object.getOwnPropertyDescriptor(entry, "minSize"));
  h.tui.stop();
  h.tui.clear();
  const mounted = new TuiAltScreen(h.terminal);
  t.after(() => mounted.stop());
  for (const child of h.children) mounted.addChild(child);
  mounted.start();
  for (const root of [h.viewport.root, replacement.root, h.viewport.root]) {
    mounted.setLayoutRoot(root);
    mounted.renderNow();
    assert.equal(Reflect.get(mounted, "layoutRoot"), root);
    assert.deepEqual(plain(mounted.getScreenLines()).slice(-2), [">", "metadata"]);
  }
  assert.equal(originalEditor.minSize, 1);
  assert.equal(replacementEditor.minSize, 1);
  assert.doesNotThrow(() => mounted.setLayoutRoot(new VStack([h.document, h.editor])));
  assert.equal(Reflect.get(mounted, "layoutRoot"), h.viewport.root, "a rejected root never replaces the native viewport");

  const unrelated = host(t);
  assert.deepEqual(unrelated.tail(), ["", ">", "", "", "metadata"]);
  const foreign = new TuiAltScreen(new MockTerminal());
  t.after(() => foreign.stop());
  const foreignChildren: typeof h.children = [...unrelated.children];
  foreignChildren[4] = h.editor;
  for (const child of foreignChildren) foreign.addChild(child);
  const foreignViewport = viewportFor(foreignChildren);
  foreign.setLayoutRoot(foreignViewport.root);
  const foreignEditor = entries(entries(foreignViewport.root)[1]!.component).find((entry) => entry.component === h.editor)!;
  assert.equal(foreignEditor.minSize, 3, "sharing only the editor cannot match another session's dock");

  restore();
  for (const [index, entry] of [originalEditor, replacementEditor].entries()) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(entry, "minSize"), descriptors[index]);
  }
  assert.equal(TuiAltScreen.prototype.setLayoutRoot, hook, "another active session retains the shared hook");
  assert.equal(otherEditor.minSize, 1);
  mounted.setLayoutRoot(replacement.root);
  assert.equal(replacementEditor.minSize, 3, "the released session is no longer watched");
  restoreOther();
  assert.equal(otherEditor.minSize, 3);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), originalHook);
});

function sidebarFixture() {
  const text = new Text(Array.from({ length: 40 }, (_, i) => `│ side ${i}`).join("\n"), 0, 0);
  const state = { enabled: true, live: true, widths: [] as number[] };
  const sidebar = {
    component: {
      render(width: number) {
        assert.ok(state.live, "a released sidebar must never render");
        state.widths.push(width);
        return text.render(width);
      },
      invalidate() { text.invalidate(); },
    },
    enabled() {
      assert.ok(state.live, "a released sidebar must never be queried");
      return state.enabled;
    },
  };
  return { text, state, sidebar };
}

const column = (lines: readonly string[], start: number, width: number) => plain(lines.map((line) => sliceByColumn(line, start, width)));

function modeSwitcher(t: TestContext, h: ReturnType<typeof host>) {
  const mode = {
    renderer: h.tui,
    fullscreenLayoutRoot: h.viewport.root,
    options: { tuiMode: h.tui.mode },
    settingsManager: { getFullscreenCopyOnSelect: () => true, getFullscreenWheelScrollLines: () => 1 },
    themeController: { rebindTui() {} },
    extensionTerminalInputSubscriptions: new Set(),
    mountInteractiveTui: Reflect.get(InteractiveMode.prototype, "mountInteractiveTui"),
    rebindExtensionTerminalInputListeners: Reflect.get(InteractiveMode.prototype, "rebindExtensionTerminalInputListeners"),
  };
  const switchMode = Reflect.get(InteractiveMode.prototype, "switchTuiMode") as (
    this: typeof mode, next: "regular" | "fullscreen", restoreProgress: boolean,
  ) => boolean;
  t.after(() => mode.renderer.stop());
  return {
    mode,
    reference: createInteractiveTuiReference(() => mode.renderer),
    switchMode(next: "regular" | "fullscreen") { assert.equal(switchMode.call(mode, next, false), true); },
    frame() {
      mode.renderer.renderNow();
      return mode.renderer instanceof TuiAltScreen ? mode.renderer.getScreenLines() : mode.renderer.captureRenderState().previousLines;
    },
  };
}

test("sidebar hides below 100 columns and reserves a quarter of wider terminals capped at 28", () => {
  for (const [width, expected] of [[-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [8, 0], [80, 0], [96, 0], [99, 0], [100, 25], [103, 25], [104, 26], [108, 27], [111, 27], [112, 28], [120, 28], [160, 28]]) {
    assert.equal(sidebarWidth(width!), expected);
  }
  for (let width = 1; width <= 200; width++) {
    const size = sidebarWidth(width);
    assert.ok(Number.isInteger(size) && size >= 0 && size <= 28);
    if (width < 100) assert.equal(size, 0);
    assert.ok(width - size >= 1);
  }
});

for (const mode of ["fullscreen", "regular"] as const) {
  test(`${mode}: sidebar reserves columns with an empty footer and bounds Unicode on resize`, (t) => {
    const h = host(t, mode, 120);
    const chatWidths: number[] = [];
    const renderDocument = h.document.render.bind(h.document);
    h.document.render = (width) => {
      chatWidths.push(width);
      return renderDocument(width);
    };
    const f = sidebarFixture();
    h.footer.clear();
    assert.deepEqual(h.footer.render(120), []);
    const restore = installCompactDock(h.tui, f.sidebar);
    t.after(restore);
    assert.deepEqual(h.tui.children, h.children);
    let wrapper: Component | undefined;
    if (h.tui instanceof TuiAltScreen) {
      wrapper = Reflect.get(h.tui, "layoutRoot");
      assert.ok(wrapper instanceof HStack);
      assert.deepEqual(entries(wrapper)[0], { component: h.viewport.root, basis: 0, grow: 1, minSize: 1 });
      assert.equal(entries(wrapper)[1]!.component, f.sidebar.component);
      assert.equal(entries(wrapper)[1]!.shrink, 0);
      assert.equal(entries(h.viewport.root)[0]!.component, h.viewport.transcript);
      assert.equal(entries(h.viewport.root)[1]!.component, h.dock);
    }
    for (const [width, rows] of [[120, 16], [100, 12], [99, 24], [80, 10], [160, 10], [100, 10]] as const) {
      h.terminal.columns = width;
      h.terminal.rows = rows;
      h.terminal.resize();
      const calls = f.state.widths.length;
      const lines = h.frame();
      const size = sidebarWidth(width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width), `every line fits ${width} columns`);
      assert.equal(chatWidths.at(-1), width - size, "the native chat uses every unreserved column");
      if (size) {
        assert.ok(f.state.widths.length > calls, "the sidebar renders when it reappears");
        assert.equal(f.state.widths.at(-1), size);
        assert.equal(column(lines.slice(-rows), width - size, size)[0], "│ side 0");
        assert.equal(column(lines, 0, width - size).at(-1), ">");
      } else {
        assert.equal(f.state.widths.length, calls, "narrow terminals never render the sidebar");
        assert.ok(lines.every((line) => !line.includes("│ side")), "hidden sidebar content disappears");
        if (h.tui instanceof TuiMainScreen) {
          assert.equal(h.tui.render(width), Container.prototype.render.call(h.tui, width), "hidden regular mode returns the native array without padding");
        }
      }
      if (wrapper) assert.equal(entries(wrapper)[1]!.basis, size, "the numeric basis follows the current terminal width");
    }
    h.terminal.columns = 100;
    h.terminal.rows = 12;
    f.text.setText("│ e\u0301 中🙂".repeat(20));
    h.tui.invalidate();
    h.terminal.resize();
    assert.ok(h.frame().every((line) => visibleWidth(line) <= 100));
    f.state.enabled = false;
    h.tui.requestRender();
    const calls = f.state.widths.length;
    assert.equal(h.frame().at(-1), ">");
    assert.equal(f.state.widths.length, calls);
    if (wrapper) assert.equal(Reflect.get(h.tui, "layoutRoot"), wrapper, "disabled wrappers stay mounted invisibly");
    else assert.equal(h.tui.render(100), Container.prototype.render.call(h.tui, 100), "disabled regular mode returns the native array");
    restore();
    restore();
    f.state.live = false;
    if (h.tui instanceof TuiAltScreen) assert.equal(Reflect.get(h.tui, "layoutRoot"), h.viewport.root);
    h.frame();
  });

  test(`${mode}: native mode switches retain sidebar visibility, focus and scroll, then release callbacks`, (t) => {
    const h = host(t, mode, 120);
    const s = modeSwitcher(t, h);
    const f = sidebarFixture();
    h.footer.clear();
    const originalMount = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
    const originalRender = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
    const editorEntry = entries(h.dock).find((entry) => entry.component === h.editor)!;
    const minSize = Object.getOwnPropertyDescriptor(editorEntry, "minSize");
    const restore = installCompactDock(s.reference, f.sidebar);
    t.after(restore);
    const mountHook = TuiAltScreen.prototype.setLayoutRoot;
    const renderHook = TuiMainScreen.prototype.render;
    for (const enabled of [true, false, true, false]) {
      f.state.enabled = enabled;
      for (const next of ["regular", "fullscreen"] as const) {
        s.switchMode(next);
        s.reference.requestRender();
        const lines = s.frame();
        assert.equal(lines.length, next === "fullscreen" ? h.terminal.rows : 41);
        const size = enabled ? sidebarWidth(h.terminal.columns) : 0;
        assert.equal(column(lines, 0, h.terminal.columns - size).at(-1), ">");
        if (enabled) assert.equal(column(lines.slice(-h.terminal.rows), h.terminal.columns - size, size)[0], "│ side 0");
        assert.equal(TuiAltScreen.prototype.setLayoutRoot, mountHook);
        assert.equal(TuiMainScreen.prototype.render, renderHook);
        assert.deepEqual(s.reference.children, h.children);
        assert.equal(s.mode.renderer.getFocusedComponent(), h.input);
        if (s.mode.renderer instanceof TuiAltScreen) {
          const wrapper = Reflect.get(s.mode.renderer, "layoutRoot") as Component;
          assert.ok(wrapper instanceof HStack);
          assert.equal(entries(wrapper)[0]!.component, h.viewport.root);
        }
      }
    }
    f.state.enabled = true;
    h.input.setText("hello");
    h.terminal.input("\x1b[D");
    const caret = h.input.getCursor();
    assert.ok(s.mode.renderer instanceof TuiAltScreen);
    s.mode.renderer.scrollToTop();
    s.frame();
    s.mode.renderer.scrollBy(4);
    s.frame();
    const scrollTop = h.viewport.transcript.scrollTop;
    s.switchMode("regular");
    s.frame();
    s.switchMode("fullscreen");
    s.frame();
    assert.ok(s.mode.renderer instanceof TuiAltScreen);
    assert.equal(s.mode.renderer.viewportTop, scrollTop);
    assert.deepEqual(h.input.getCursor(), caret);
    h.terminal.input("X");
    assert.equal(h.input.getText(), "hellXo");
    restore();
    restore();
    f.state.live = false;
    assert.equal(Reflect.get(s.mode.renderer, "layoutRoot"), h.viewport.root);
    assert.deepEqual(Object.getOwnPropertyDescriptor(editorEntry, "minSize"), minSize);
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), originalMount);
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), originalRender);
    for (const next of ["regular", "fullscreen", "regular"] as const) {
      s.switchMode(next);
      assert.ok(s.frame().every((line) => !stripTerminalSequences(line).includes("│ side")));
    }
  });
}

test("regular: short transcripts show the sidebar from the top with the editor at the bottom", (t) => {
  const h = host(t, "regular", 120);
  const f = sidebarFixture();
  h.document.clear();
  h.document.addChild(new Text("short", 0, 0));
  h.footer.clear();
  const restore = installCompactDock(h.tui, f.sidebar);
  t.after(restore);
  const size = sidebarWidth(h.terminal.columns);
  const lines = h.tui.render(120);
  assert.equal(lines.length, h.terminal.rows);
  assert.deepEqual(column(lines, 0, 120 - size), [...Array<string>(14).fill(""), "short", ">"]);
  assert.deepEqual(column(lines, 120 - size, size), Array.from({ length: 16 }, (_, i) => `│ side ${i}`));
  assert.equal(h.tui.render(120), lines);
  assert.equal(h.frame().length, 16);
  h.input.setText("first\nsecond");
  assert.deepEqual(column(h.tui.render(120), 0, 120 - size).slice(-3), ["short", "| first", "> second"]);
  for (const width of [99, 80]) {
    h.terminal.columns = width;
    const calls = f.state.widths.length;
    const native = h.tui.render(width);
    assert.equal(native, Container.prototype.render.call(h.tui, width));
    assert.deepEqual(plain(native), ["short", "| first", "> second"], "narrow terminals add no viewport padding");
    assert.equal(f.state.widths.length, calls, "narrow terminals never render the sidebar");
  }
  h.terminal.columns = 120;
  f.state.enabled = false;
  const native = h.tui.render(120);
  assert.equal(native, Container.prototype.render.call(h.tui, 120));
  assert.deepEqual(plain(native), ["short", "| first", "> second"], "disabled mode adds no viewport padding");
  assert.equal(lines.length, 16, "later frames never alter cached composed output");
});

test("regular: composition preserves history and images, caches identities and never scans an unchanged history", (t) => {
  const h = host(t, "regular", 120);
  const f = sidebarFixture();
  const image = "\x1b_Ga=T,f=100;AAAA\x1b\\";
  const history = Array.from({ length: 10_000 }, (_, i) => `history ${i}`);
  history[2] = image;
  history[history.length - 4] = image;
  Object.freeze(history);
  h.document.clear();
  h.document.addChild({ render: () => history, invalidate() {} });
  h.footer.clear();
  const restore = installCompactDock(h.tui, f.sidebar);
  t.after(restore);
  const size = sidebarWidth(120);
  const main = Container.prototype.render.call(h.tui, 120 - size);
  const side = f.sidebar.component.render(size);
  const savedMain = [...main];
  const savedSide = [...side];
  let prefixReads = 0;
  Object.defineProperty(main, "0", { enumerable: true, configurable: true, get() { prefixReads++; return savedMain[0]; } });
  Object.freeze(main);
  Object.freeze(side);
  const lines = h.tui.render(120);
  const start = main.length - h.terminal.rows;
  assert.deepEqual(lines.slice(0, start), savedMain.slice(0, start), "scrollback prefix stays byte-for-byte unchanged without padding");
  assert.equal(lines[2], image);
  assert.equal(lines[history.length - 4], image, "viewport images pass through composition untouched");
  assert.equal(column(lines.slice(start), 120 - size, size)[0], "│ side 0");
  prefixReads = 0;
  assert.equal(h.tui.render(120), lines);
  assert.equal(h.tui.render(120), lines);
  assert.equal(prefixReads, 0, "unchanged composition does not reread any history prefix");
  assert.deepEqual(main, savedMain);
  assert.deepEqual(side, savedSide);
  const savedLines = [...lines];
  f.text.setText("│ changed");
  const changed = h.tui.render(120);
  assert.notEqual(changed, lines);
  assert.equal(h.tui.render(120), changed);
  assert.equal(column(changed.slice(start), 120 - size, size)[0], "│ changed");
  assert.deepEqual(lines, savedLines);
  h.terminal.rows = 20;
  const taller = h.tui.render(120);
  assert.notEqual(taller, changed);
  assert.equal(h.tui.render(120), taller);
  h.terminal.columns = 100;
  const narrower = h.tui.render(100);
  assert.notEqual(narrower, taller);
  assert.equal(h.tui.render(100), narrower);
  assert.equal(f.state.widths.at(-1), 25);
});

test("fullscreen: sidebar visibility and basis follow the rendered viewport width", (t) => {
  const h = host(t, "fullscreen", 200);
  const f = sidebarFixture();
  const restore = installCompactDock(h.tui, f.sidebar);
  t.after(restore);
  const wrapper = Reflect.get(h.tui, "layoutRoot");
  assert.ok(wrapper instanceof HStack);
  const narrow = wrapper.render(80);
  assert.ok(narrow.every((line) => !stripTerminalSequences(line).includes("│ side")));
  assert.equal(entries(wrapper)[1]!.basis, 0);
  const calls = f.state.widths.length;
  const wide = wrapper.render(120);
  const size = sidebarWidth(120);
  assert.equal(entries(wrapper)[1]!.basis, size);
  assert.equal(f.state.widths.length, calls + 2);
  assert.equal(f.state.widths.at(-1), size);
  assert.equal(column(wide, 120 - size, size)[0], "│ side 0");
  assert.equal(h.terminal.columns, 200);
});

test("fullscreen: sidebar metadata keeps native transcript wheel and editor/sidebar mouse coordinates", (t) => {
  const h = host(t, "fullscreen", 120);
  assert.ok(h.tui instanceof TuiAltScreen);
  const f = sidebarFixture();
  const events: TuiMouseEvent[] = [];
  Object.assign(f.sidebar.component, { handleMouse(event: TuiMouseEvent) { events.push(event); return { handled: true }; } });
  const restore = installCompactDock(h.tui, f.sidebar);
  t.after(restore);
  const size = sidebarWidth(120);
  const width = 120 - size;
  const frame = () => column(h.frame(), 0, width);
  frame();
  h.tui.scrollToTop();
  assert.match(frame()[0]!, /^message 0/);
  assert.equal<number>(h.tui.viewportTop, 0);
  h.tui.scrollToBottom();
  frame();
  const bottom = h.tui.viewportTop;
  h.terminal.input("\x1b[<64;2;2M");
  frame();
  assert.ok(h.tui.viewportTop < bottom);
  assert.equal(h.tui.isFollowingOutput, false);
  h.tui.scrollToBottom();
  h.input.setText("hello\nworld");
  const row = frame().indexOf("| hello") + 1;
  assert.ok(row > 0);
  h.terminal.input(`\x1b[<0;3;${row}M`);
  h.terminal.input(`\x1b[<0;3;${row}m`);
  h.terminal.input("X");
  assert.equal(h.input.getText(), "Xhello\nworld");
  assert.deepEqual(frame().slice(-3), ["> Xhello", "| world", "metadata"]);
  h.terminal.input(`\x1b[<0;${width + 3};2M`);
  h.terminal.input(`\x1b[<0;${width + 3};2m`);
  assert.ok(events.length > 0);
  assert.equal(events[0]!.x, 2);
  assert.equal(events[0]!.y, 1);
  assert.equal(events[0]!.width, size);
  assert.equal(events[0]!.height, h.terminal.rows);
  assert.equal(events[0]!.screenX, width + 2);
  assert.equal(entries(h.viewport.root)[0]!.component, h.viewport.transcript);
  assert.deepEqual(h.tui.children, h.children);
});

test("fullscreen: native project double-clicks open one terminal without a preview", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const h = host(t, "fullscreen", 120);
  const actions: SidebarAction[] = [];
  const sidebar = new PiutifySidebar(() => theme, () => h.terminal.rows, () => h.tui.requestRender(), (action) => actions.push(action), () => {});
  t.after(() => sidebar.update(undefined));
  sidebar.update({
    cwd: "/work/current", elapsed: 0, working: false, turns: 0, model: "Fixture", thinking: "high", context: "", statuses: "",
    projects: [{ cwd: "/work/project with spaces", updatedAt: 1000, sessions: [] }],
  });
  const restore = installCompactDock(h.tui, { component: sidebar, enabled: () => true });
  t.after(restore);
  const size = sidebarWidth(120);
  const x = 120 - size + 3;
  assert.match(column(h.frame(), 120 - size, size)[7]!, /project with spaces/);
  const click = () => {
    h.terminal.input(`\x1b[<0;${x};8M`);
    h.terminal.input(`\x1b[<0;${x};8m`);
  };
  click();
  assert.deepEqual(actions, []);
  t.mock.timers.tick(200);
  click();
  assert.deepEqual(actions, [{ type: "terminal", cwd: "/work/project with spaces" }]);
  t.mock.timers.tick(1000);
  assert.equal(actions.length, 1, "the first click does not open a preview after the terminal");
});

test("sidebar hooks scope full child sets, share prototypes and restore every touched renderer and root", (t) => {
  const h = host(t, "fullscreen", 120);
  const other = host(t, "regular", 120);
  const unrelated = host(t, "regular", 120);
  const f = sidebarFixture();
  const g = sidebarFixture();
  const originalMount = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
  const originalRender = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const originalAbove = Object.getOwnPropertyDescriptors(h.widgetsAbove);
  const originalEditor = entries(h.dock).find((entry) => entry.component === h.editor)!;
  const minSize = Object.getOwnPropertyDescriptor(originalEditor, "minSize");
  const restore = installCompactDock(h.tui, f.sidebar);
  t.after(restore);
  const mountHook = TuiAltScreen.prototype.setLayoutRoot;
  const renderHook = TuiMainScreen.prototype.render;
  const restoreOther = installCompactDock(other.tui, g.sidebar);
  t.after(restoreOther);
  assert.equal(TuiAltScreen.prototype.setLayoutRoot, mountHook);
  assert.equal(TuiMainScreen.prototype.render, renderHook);
  assert.equal(unrelated.tui.render(120), Container.prototype.render.call(unrelated.tui, 120));
  const replacement = createChatViewport({
    document: h.document, pendingMessages: h.pendingMessages, status: h.status,
    widgetsAbove: h.widgetsAbove, editor: h.editor, widgetsBelow: h.widgetsBelow, footer: h.footer,
  });
  const replacementEditor = entries(entries(replacement.root)[1]!.component).find((entry) => entry.component === h.editor)!;
  const replacementMinSize = Object.getOwnPropertyDescriptor(replacementEditor, "minSize");
  const mounted = new TuiAltScreen(new MockTerminal());
  t.after(() => mounted.stop());
  for (const child of h.children) mounted.addChild(child);
  for (const root of [h.viewport.root, replacement.root, h.viewport.root, replacement.root]) {
    mounted.setLayoutRoot(root);
    const wrapper = Reflect.get(mounted, "layoutRoot") as Component;
    assert.ok(wrapper instanceof HStack);
    assert.equal(entries(wrapper)[0]!.component, root);
    mounted.setLayoutRoot(wrapper);
    assert.equal(Reflect.get(mounted, "layoutRoot"), wrapper, "remounting our own wrapper is idempotent");
  }
  const current = Reflect.get(mounted, "layoutRoot");
  assert.doesNotThrow(() => mounted.setLayoutRoot(new VStack([h.document, h.editor])));
  assert.equal(Reflect.get(mounted, "layoutRoot"), current);
  const foreign = new TuiMainScreen(new MockTerminal());
  t.after(() => foreign.stop());
  const foreignChildren = [...unrelated.children];
  foreignChildren[4] = h.editor;
  for (const child of foreignChildren) foreign.addChild(child);
  const calls = f.state.widths.length;
  assert.equal(foreign.render(120), Container.prototype.render.call(foreign, 120), "sharing only an editor never matches a session");
  assert.equal(f.state.widths.length, calls);
  restore();
  restore();
  f.state.live = false;
  assert.equal(Reflect.get(h.tui, "layoutRoot"), h.viewport.root);
  assert.equal(Reflect.get(mounted, "layoutRoot"), replacement.root);
  assert.deepEqual(Object.getOwnPropertyDescriptor(originalEditor, "minSize"), minSize);
  assert.deepEqual(Object.getOwnPropertyDescriptor(replacementEditor, "minSize"), replacementMinSize);
  for (const key of ["render", "handleMouse"] as const) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(h.widgetsAbove, key), originalAbove[key]);
  }
  assert.equal(TuiAltScreen.prototype.setLayoutRoot, mountHook, "another sidebar session retains the shared hooks");
  assert.equal(TuiMainScreen.prototype.render, renderHook);
  h.frame();
  foreign.render(120);
  mounted.setLayoutRoot(h.viewport.root);
  assert.equal(Reflect.get(mounted, "layoutRoot"), h.viewport.root);
  assert.match(other.frame().at(-1)!, /│ side/);
  restoreOther();
  restoreOther();
  g.state.live = false;
  other.frame();
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), originalMount);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), originalRender);
});

test("sidebar cleanup preserves later root, container and prototype changes", (t) => {
  const h = host(t, "fullscreen", 120);
  assert.ok(h.tui instanceof TuiAltScreen);
  const f = sidebarFixture();
  const originalMount = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot")!;
  const originalRender = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const restore = installCompactDock(h.tui, f.sidebar);
  const mountHook = TuiAltScreen.prototype.setLayoutRoot;
  const renderHook = TuiMainScreen.prototype.render;
  const laterMount: typeof mountHook = function (this: TuiAltScreen, root) { mountHook.call(this, root); };
  const laterRender: typeof renderHook = function (this: TuiMainScreen, width) { return renderHook.call(this, width); };
  Object.defineProperty(TuiAltScreen.prototype, "setLayoutRoot", { ...originalMount, value: laterMount });
  Object.defineProperty(TuiMainScreen.prototype, "render", { configurable: true, writable: true, value: laterRender });
  const laterAbove = () => ["later widget output"];
  h.widgetsAbove.render = laterAbove;
  h.tui.setLayoutRoot(undefined);
  t.after(() => {
    restore();
    Object.defineProperty(TuiAltScreen.prototype, "setLayoutRoot", originalMount);
    if (originalRender) Object.defineProperty(TuiMainScreen.prototype, "render", originalRender);
    else Reflect.deleteProperty(TuiMainScreen.prototype, "render");
  });
  restore();
  restore();
  f.state.live = false;
  assert.equal(Reflect.get(h.tui, "layoutRoot"), undefined);
  assert.equal(h.widgetsAbove.render, laterAbove);
  assert.equal(TuiAltScreen.prototype.setLayoutRoot, laterMount);
  assert.equal(TuiMainScreen.prototype.render, laterRender);
  const regular = new TuiMainScreen(new MockTerminal());
  for (const child of h.children) regular.addChild(child);
  assert.equal(regular.render(120), Container.prototype.render.call(regular, 120), "retained third-party hook chains cannot call released callbacks");
});
