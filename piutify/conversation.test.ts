import assert from "node:assert/strict";
import { test } from "node:test";
import { MockTerminal } from "../tests/mock-terminal.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent, createReadToolDefinition, initTheme, ToolExecutionComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  Container, getCapabilities, Image, MouseRegion, setCapabilities, Spacer, Text, TuiAltScreen, TuiMainScreen,
  stripTerminalSequences, visibleWidth, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { createInteractiveTuiReference, InteractiveMode } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";
import { installConversationColumn } from "./conversation.ts";
import { installCompactDock } from "./dock.ts";

initTheme("dark");
const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences);
const message = (text: string): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], api: "openai-responses", provider: "fixture", model: "fixture", timestamp: 1000,
  stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const mouse = (x: number, y: number, width = 80, height = 50): TuiMouseEvent => ({
  type: "click", button: "left", x, y, screenX: x, screenY: y, width, height, shift: false, alt: false, ctrl: false,
});
function readTool(text: string): ToolExecutionComponent {
  const tool = new ToolExecutionComponent("read", "read-call", { path: "fixture.txt" }, { outputPad: 1 },
    createReadToolDefinition(process.cwd()), { requestRender() {} } as unknown as TUI, process.cwd());
  tool.updateResult({ content: [{ type: "text", text }], details: undefined, isError: false });
  return tool;
}

test("native user, assistant and tool content share one column and rewrap on resize and configuration changes", (t) => {
  const tool = readTool("tool output 界🙂e\u0301 ".repeat(20));
  tool.setExpanded(true);
  const children = [
    new UserMessageComponent("short prompt"),
    new AssistantMessageComponent(message("answer " + "word 界🙂e\u0301 ".repeat(30))),
    tool,
  ];
  const document = new Container();
  const widths = children.map(() => [] as number[]);
  children.forEach((child, index) => {
    const render = child.render.bind(child);
    child.render = (width) => { widths[index]!.push(width); return render(width); };
    document.addChild(child);
  });
  let target = 40;
  const restore = installConversationColumn(document, () => target);
  t.after(restore);
  const initial = document.render(100);
  const saved = [...initial];
  for (const [configured, available, effective, margin] of [
    [40, 100, 40, 30], [40, 101, 40, 30], [40, 64, 40, 12], [40, 24, 24, 0],
    [24, 100, 24, 38], [60, 100, 60, 20], [40, 100, 40, 30],
  ] as const) {
    target = configured;
    const native = Container.prototype.render.call(document, effective);
    const before = [...native];
    const lines = document.render(available);
    assert.deepEqual(widths.map((seen) => seen.at(-1)), [effective, effective, effective]);
    assert.deepEqual(plain(lines).map((line) => line.slice(margin)), plain(native));
    for (const text of ["short prompt", "answer", "read"]) {
      assert.equal(plain(lines).find((line) => line.includes(text))?.indexOf(text), margin + 1);
    }
    assert.ok(lines.every((line) => visibleWidth(line) <= available));
    if (effective === 24) assert.ok(lines.length > initial.length, "narrowing wraps the existing native content");
    assert.deepEqual(native, before, "padding never changes the native frame");
    assert.deepEqual(initial, saved, "resizing never changes an earlier padded frame");
  }
  assert.deepEqual(document.children, children);
});

test("cached padding reuses unchanged native output and disabled or fitting columns return the native array", (t) => {
  const text = new Text(Array.from({ length: 1000 }, (_, i) => `history ${i}`).join("\n"), 0, 0);
  const document = new Container();
  document.addChild(text);
  const nativeRender = document.render.bind(document);
  let target: number | undefined;
  t.after(installConversationColumn(document, () => target));
  assert.equal(document.render(80), nativeRender(80));
  target = 40;
  const native = nativeRender(40);
  const savedNative = [...native];
  let reads = 0;
  Object.defineProperty(native, "0", { enumerable: true, configurable: true, get() { reads++; return savedNative[0]; } });
  Object.freeze(native);
  const padded = document.render(80);
  const savedPadded = [...padded];
  assert.notEqual(padded, native);
  reads = 0;
  assert.equal(document.render(80), padded);
  assert.equal(document.render(81), padded, "an extra right-hand column leaves the same frame");
  assert.equal(reads, 0, "unchanged padding does not scan history again");
  const resized = document.render(82);
  assert.notEqual(resized, padded);
  assert.equal(stripTerminalSequences(resized[0]!).indexOf("history"), 21);
  for (target of [undefined, 80, 200]) assert.equal(document.render(80), nativeRender(80));
  target = 40;
  text.setText("updated");
  const updated = document.render(80);
  assert.notEqual(updated, padded);
  assert.match(updated[0]!, /updated/);
  assert.equal(document.render(80), updated);
  assert.deepEqual(native, savedNative);
  assert.deepEqual(padded, savedPadded);
});

test("native prompt zones stay at column zero with padding after every OSC 133 prefix", (t) => {
  const start = "\x1b]133;A\x07";
  const end = "\x1b]133;B\x07\x1b]133;C\x07";
  const st = "\x1b]133;A\x1b\\\x1b]133;B\x1b\\\x1b]133;C\x1b\\";
  const document = new Container();
  document.addChild(new UserMessageComponent("prompt"));
  document.addChild(new AssistantMessageComponent(message("answer")));
  document.addChild(new Text(st + "marked", 0, 0));
  const native = document.render(40);
  const saved = [...native];
  t.after(installConversationColumn(document, () => 40));
  const lines = document.render(80);
  for (const prefix of [start, end, st]) {
    const rows = native.flatMap((line, index) => line.startsWith(prefix) ? [index] : []);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.ok(lines[row]!.startsWith(prefix + " ".repeat(20)));
      assert.equal(lines[row]!.slice(prefix.length + 20), native[row]!.slice(prefix.length));
    }
  }
  assert.ok(native.includes(start), "native assistant spacing includes a marker-only row");
  assert.equal(lines[native.indexOf(start)], start + " ".repeat(20));
  assert.deepEqual(native, saved);
});

for (const protocol of ["kitty", "iterm2"] as const) test(`${protocol}: native image sequences and their empty placeholder rows survive column padding`, (t) => {
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH2QAAAAASUVORK5CYII=";
  const image = new Image(png, "image/png", { fallbackColor: (text) => text },
    { maxHeightCells: 12, imageId: 7 }, { widthPx: 20, heightPx: 400 });
  const document = new Container();
  document.addChild(new Text("caption", 0, 0));
  document.addChild(image);
  const native = document.render(40);
  const saved = [...native];
  Object.freeze(native);
  const sequence = protocol === "kitty" ? /\x1b_G/ : /\x1b\]1337;File=/;
  const imageRow = native.findIndex((line) => sequence.test(line));
  assert.ok(imageRow >= 0);
  assert.ok(native.some((line) => line === ""), "the native image reserves multiple terminal rows");
  t.after(installConversationColumn(document, () => 40));
  for (const [available, margin] of [[80, 20], [81, 20], [100, 30]] as const) {
    const lines = document.render(available);
    assert.equal(lines.length, native.length);
    assert.equal(lines[imageRow]!.slice(margin), native[imageRow], "all image control bytes remain unchanged");
    for (const [row, line] of native.entries()) if (line === "") assert.equal(lines[row], "");
    assert.equal(document.render(available), lines);
  }
  assert.deepEqual(native, saved);
});

test("column mouse dispatch keeps native child offsets, capture and focus metadata through resizing", (t) => {
  const events: TuiMouseEvent[] = [];
  const region = new MouseRegion(new Text("first\nsecond", 0, 0), (event) => {
    events.push(event);
    return { handled: true, capture: true, focus: true, render: false };
  });
  const document = new Container();
  document.addChild(new Spacer(2));
  document.addChild(region);
  let target = 40;
  t.after(installConversationColumn(document, () => target));
  document.render(81);
  for (const x of [19, 60, 80]) assert.equal(document.handleMouse(mouse(x, 3, 81)), undefined);
  assert.equal(events.length, 0);
  const event = Object.freeze({ ...mouse(23, 3, 81), screenX: 103, screenY: 73, shift: true, alt: true, ctrl: true, clickCount: 2 });
  const result = document.handleMouse(event);
  assert.deepEqual(events.at(-1), { ...event, x: 3, y: 1, width: 40, height: 2 });
  assert.ok(result);
  assert.equal(result.handled, true);
  assert.equal(result.capture, true);
  assert.equal(result.focus, true);
  assert.equal(result.render, false);
  assert.equal(result.focusTarget, region);
  assert.deepEqual(result.target, { component: region, originX: 100, originY: 72, width: 40, height: 2 });
  for (const x of [20, 59]) {
    assert.equal(document.handleMouse(mouse(x, 2, 81))?.handled, true);
    assert.equal(events.at(-1)?.x, x - 20, "both edge cells belong to the column");
  }
  target = 24;
  assert.equal(document.handleMouse(mouse(29, 2))?.handled, true);
  assert.equal(events.at(-1)?.x, 1);
  assert.equal(events.at(-1)?.width, 24, "config changes apply before the next render");
  assert.equal(document.handleMouse(mouse(2, 2, 16))?.handled, true);
  assert.equal(events.at(-1)?.x, 2);
  assert.equal(events.at(-1)?.width, 16, "narrow terminals use their native full width");
});

test("clicking an actual native tool through the column expands and collapses its complete output", (t) => {
  const tool = readTool(Array.from({ length: 25 }, (_, i) => `output ${i}`).join("\n"));
  const document = new Container();
  document.addChild(new UserMessageComponent("earlier prompt"));
  document.addChild(new AssistantMessageComponent(message("earlier answer")));
  document.addChild(tool);
  let target = 40;
  t.after(installConversationColumn(document, () => target));
  const collapsed = document.render(80);
  const saved = [...collapsed];
  assert.doesNotMatch(plain(collapsed).join("\n"), /output 24/);
  const header = plain(collapsed).findIndex((line) => line.includes("read fixture.txt"));
  assert.ok(header >= 0);
  assert.equal(document.handleMouse(mouse(22, header))?.handled, true);
  const expanded = document.render(80);
  assert.ok(expanded.length > collapsed.length);
  assert.match(plain(expanded).join("\n"), /output 0[\s\S]*output 24/);
  target = 32;
  const resized = document.render(100);
  const resizedHeader = plain(resized).findIndex((line) => line.includes("read fixture.txt"));
  assert.ok(resizedHeader >= 0);
  assert.equal(document.handleMouse(mouse(36, resizedHeader, 100))?.handled, true);
  assert.doesNotMatch(plain(document.render(100)).join("\n"), /output 24/);
  assert.deepEqual(collapsed, saved, "expansion leaves old frames intact");
});

test("cleanup restores inherited and own method descriptors and leaves a replacement installation intact", (t) => {
  for (const ownMethods of [false, true]) {
    const document = new Container();
    document.addChild(new Text("native", 0, 0));
    if (ownMethods) {
      const nativeMouse = document.handleMouse.bind(document);
      Object.defineProperty(document, "render", { configurable: true, enumerable: false, writable: false, value: document.render });
      Object.defineProperty(document, "handleMouse", { configurable: true, enumerable: false, get: () => nativeMouse });
    }
    const descriptors = ["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key));
    let live = true;
    const restore = installConversationColumn(document, () => { assert.ok(live, "stale configuration accessed"); return 40; });
    t.after(restore);
    assert.equal(stripTerminalSequences(document.render(80)[0]!).indexOf("native"), 20);
    const retainedRender = document.render;
    const retainedMouse = document.handleMouse;
    restore();
    restore();
    live = false;
    assert.deepEqual(["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key)), descriptors);
    assert.equal(retainedRender.call(document, 80), Container.prototype.render.call(document, 80));
    assert.equal(retainedMouse.call(document, mouse(0, 0)), undefined);
    const replacement = installConversationColumn(document, () => 24);
    t.after(replacement);
    const replacementRender = document.render;
    const replacementMouse = document.handleMouse;
    restore();
    assert.equal(document.render, replacementRender);
    assert.equal(document.handleMouse, replacementMouse);
    assert.equal(stripTerminalSequences(document.render(80)[0]!).indexOf("native"), 28);
    replacement();
    assert.deepEqual(["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key)), descriptors);
  }
});

test("cleanup preserves later wrappers and their retained calls cannot query stale configuration", (t) => {
  const events: TuiMouseEvent[] = [];
  const document = new Container();
  document.addChild(new MouseRegion(new Text("native", 0, 0), (event) => { events.push(event); return { handled: true }; }));
  let live = true;
  const restore = installConversationColumn(document, () => { assert.ok(live, "stale configuration accessed"); return 40; });
  t.after(restore);
  const render = document.render;
  const handleMouse = document.handleMouse;
  const laterRender: Container["render"] = (width) => render.call(document, width);
  const laterMouse: Container["handleMouse"] = (event) => handleMouse.call(document, event);
  Object.defineProperties(document, {
    render: { configurable: true, enumerable: false, writable: true, value: laterRender },
    handleMouse: { configurable: true, enumerable: false, writable: true, value: laterMouse },
  });
  const descriptors = ["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key));
  assert.equal(stripTerminalSequences(document.render(80)[0]!).indexOf("native"), 20);
  restore();
  restore();
  live = false;
  assert.deepEqual(["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key)), descriptors);
  assert.equal(document.render(80), Container.prototype.render.call(document, 80));
  assert.equal(document.handleMouse(mouse(0, 0))?.handled, true);
  assert.deepEqual(events.at(-1), { ...mouse(0, 0), height: 1 });
  assert.equal(document.handleMouse(mouse(79, 0))?.handled, true, "retained wrappers restore the entire native hit area");
});

test("native sidebar and regular/fullscreen remounts center document and pending messages in the remaining chat width", (t) => {
  const terminal = new MockTerminal();
  terminal.columns = 120;
  terminal.rows = 12;
  const document = new Container();
  document.addChild(new Text("transcript", 0, 0));
  const pendingMessages = new Container();
  pendingMessages.addChild(new Text("queued", 0, 0));
  const status = new Container();
  status.addChild(new Text("status", 0, 0));
  const widgetsAbove = new Container();
  const editor = new Container();
  editor.addChild(new Text(">", 0, 0));
  const widgetsBelow = new Container();
  const footer = new Container();
  const viewport = createChatViewport({ document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer, scrollbar: "hidden" });
  const children = [document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer];
  const mode = {
    renderer: new TuiMainScreen(terminal) as TuiMainScreen | TuiAltScreen,
    fullscreenLayoutRoot: viewport.root,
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
  for (const child of children) mode.renderer.addChild(child);
  let enabled = true;
  const restoreDocument = installConversationColumn(document, () => 40);
  const restorePending = installConversationColumn(pendingMessages, () => 40);
  const restoreDock = installCompactDock(createInteractiveTuiReference(() => mode.renderer), {
    component: new Text("sidebar", 0, 0), enabled: () => enabled,
  });
  t.after(() => { restoreDock(); restorePending(); restoreDocument(); mode.renderer.stop(); });
  mode.renderer.start();
  for (const [columns, sidebar, margin] of [[120, true, 26], [120, false, 40], [100, true, 17], [80, true, 20], [32, true, 0]] as const) {
    terminal.columns = columns;
    enabled = sidebar;
    for (const next of ["fullscreen", "regular", "fullscreen"] as const) {
      assert.equal(switchMode.call(mode, next, false), true);
      mode.renderer.renderNow();
      const lines = plain(mode.renderer instanceof TuiAltScreen ? mode.renderer.getScreenLines() : mode.renderer.captureRenderState().previousLines);
      for (const text of ["transcript", "queued"]) assert.equal(lines.find((line) => line.includes(text))?.indexOf(text), margin);
      for (const text of ["status", ">"]) assert.equal(lines.find((line) => line.includes(text))?.indexOf(text), 0);
      assert.equal(lines.some((line) => line.includes("sidebar")), sidebar && columns >= 100);
      assert.deepEqual(mode.renderer.children, children);
    }
  }
});


test("out-of-order cleanup keeps an overlapping patch active and restores native methods only when the stack empties", (t) => {
  const events: TuiMouseEvent[] = [];
  const document = new Container();
  document.addChild(new MouseRegion(new Text("native", 0, 0), (event) => { events.push(event); return { handled: true }; }));
  const descriptors = ["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key));
  const lower = installConversationColumn(document, () => 40);
  t.after(lower);
  const upper = installConversationColumn(document, () => 24);
  t.after(upper);
  assert.equal(stripTerminalSequences(document.render(80)[0]!).indexOf("native"), 28);
  const upperRender = document.render;
  const upperMouse = document.handleMouse;
  lower();
  lower();
  assert.equal(document.render, upperRender);
  assert.equal(document.handleMouse, upperMouse);
  assert.equal(stripTerminalSequences(document.render(80)[0]!).indexOf("native"), 28);
  assert.equal(document.handleMouse(mouse(30, 0))?.handled, true);
  assert.equal(events.at(-1)?.x, 2);
  assert.equal(events.at(-1)?.width, 24);
  upper();
  upper();
  assert.deepEqual(["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(document, key)), descriptors);
  assert.equal(document.render(80), Container.prototype.render.call(document, 80));
  assert.equal(upperRender.call(document, 80), Container.prototype.render.call(document, 80));
});
