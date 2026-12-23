import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { AssistantMessageComponent, UserMessageComponent, SessionManager, initTheme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, CURSOR_MARKER, stripTerminalSequences, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {
  getEditorTheme, loadThemeFromPath, setRegisteredThemes, setThemeJsonValidator, theme,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { validateThemeJson } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js";
import { InteractiveThemeController } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-controller.js";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import piutify, { footerLine, footerShimmer } from "./index.ts";
import { SessionService, TerminalCanvas } from "./session-service.ts";
import type { SidebarProject } from "./projects.ts";
import type { SessionFacts } from "../session-facts.ts";
import { installThinCursor, PiutifyEditor } from "./editor.ts";

initTheme("dark");
setThemeJsonValidator(validateThemeJson);
const dark = loadThemeFromPath(fileURLToPath(new URL("./themes/piutify-dark.json", import.meta.url)));
const light = loadThemeFromPath(fileURLToPath(new URL("./themes/piutify-light.json", import.meta.url)));

function editor() {
  return new PiutifyEditor(
    { terminal: { rows: 24, write() {} }, requestRender() {}, getShowHardwareCursor: () => false, setShowHardwareCursor() {} } as unknown as TUI,
    getEditorTheme(), KeybindingsManager.create(), () => dark,
  );
}

function click(x: number, y: number, height = 1): TuiMouseEvent {
  return { type: "click", button: "left", x, y, screenX: x, screenY: y, width: 80, height, shift: false, alt: false, ctrl: false };
}

const plain = (component: Component, width = 80) => component.render(width).map(stripTerminalSequences);

test("reference palettes validate and use cyan actions, mint prompts, magenta syntax and matching canvases", () => {
  assert.equal(dark.name, "piutify-dark");
  assert.equal(light.name, "piutify-light");
  assert.equal(dark.appearance, "dark");
  assert.equal(light.appearance, "light");
  for (const palette of [dark, light]) {
    assert.equal(palette.fg("accent", "View"), palette.fg("toolTitle", "View"));
    assert.equal(palette.fg("syntaxKeyword", "const"), palette.fg("thinkingHigh", "const"));
    assert.equal(palette.bg("toolPendingBg", " "), palette.bg("toolSuccessBg", " "));
  }
});

test("empty and short prompts use exactly one row after the host reapplies padding", () => {
  const input = editor();
  input.focused = true;
  for (const text of ["", "hello", "hello 界🙂e\u0301"]) {
    input.setText(text);
    input.setPaddingX(5);
    assert.equal(input.getPaddingX(), 0);
    for (const width of [20, 80, 160]) {
      const lines = input.render(width);
      assert.equal(lines.length, 1);
      assert.equal(stripTerminalSequences(lines[0]!).trimEnd(), `> ${text}`.trimEnd());
      assert.ok(lines[0]!.includes(CURSOR_MARKER));
      assert.ok(visibleWidth(lines[0]!) <= width);
      assert.doesNotMatch(stripTerminalSequences(lines[0]!), /[─│╭╰]|piutify:/);
    }
  }
});

test("wrapping and explicit newlines add only content rows and keep the cursor visible on resize", () => {
  const input = editor();
  input.focused = true;
  input.setText("first line\nsecond line");
  assert.equal(input.render(80).length, 2);
  assert.deepEqual(plain(input).map((line) => line.trimEnd()), ["| first line", "> second line"]);
  for (const width of [0, 1, 2, 3, 8, 20, 80]) {
    const lines = input.render(width);
    assert.ok(lines.length <= 7);
    for (const line of lines) assert.ok(visibleWidth(line) <= width);
    if (width >= 3) {
      const cursorRow = lines.findIndex((line) => line.includes(CURSOR_MARKER));
      assert.ok(cursorRow >= 0);
      const gap = width >= 4 ? " " : "";
      assert.ok(stripTerminalSequences(lines[cursorRow]!).startsWith(">" + gap));
      lines.forEach((line, index) => assert.ok(stripTerminalSequences(line).startsWith((index === cursorRow ? ">" : "|") + gap)));
    }
  }
  input.setText(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
  for (const width of [20, 80, 40]) {
    const lines = input.render(width);
    assert.equal(lines.length, 7);
    assert.equal(lines.filter((line) => line.includes(CURSOR_MARKER)).length, 1);
    assert.match(plain(input, width).at(-1)!, /line 29/);
  }
  input.setText("short");
  assert.equal(input.render(80).length, 1);
});

test("prompt follows native cursor movement between logical and wrapped rows, including without focus", () => {
  const input = editor();
  for (const focused of [true, false]) {
    input.focused = focused;
    input.setText("first\nsecond\nthird");
    assert.deepEqual(plain(input).map((line) => line.trimEnd()), ["| first", "| second", "> third"]);
    input.handleInput("\x1b[A");
    assert.deepEqual(plain(input).map((line) => line.trimEnd()), ["| first", "> second", "| third"]);
    input.handleInput("\x1b[B");
    assert.ok(plain(input)[2]!.startsWith("> "));

    input.setText("abcdefghijkl");
    assert.deepEqual(plain(input, 8).map((line) => line.trimEnd()), ["| abcde", "| fghij", "> kl"]);
    input.handleInput("\x1b[A");
    assert.deepEqual(input.getCursor(), { line: 0, col: 7 });
    assert.deepEqual(plain(input, 8).map((line) => line.trimEnd()), ["| abcde", "> fghij", "| kl"]);
    const lines = input.render(8);
    assert.equal(lines.filter((line) => line.includes(CURSOR_MARKER)).length, focused ? 1 : 0);
    if (focused) assert.equal(visibleWidth(lines[1]!.slice(0, lines[1]!.indexOf(CURSOR_MARKER))), 4);
    assert.deepEqual(plain(input, 80).map((line) => line.trimEnd()), ["> abcdefghijkl"]);
  }
});

test("prompt follows the cursor through the native scrolled viewport", () => {
  const input = editor();
  input.focused = true;
  input.setText(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
  assert.deepEqual(plain(input).map((line) => line.trimEnd()), [
    "| line 23", "| line 24", "| line 25", "| line 26", "| line 27", "| line 28", "> line 29",
  ]);
  input.handleInput("\x1b[A");
  assert.deepEqual(plain(input).map((line) => line.trimEnd()), [
    "| line 23", "| line 24", "| line 25", "| line 26", "| line 27", "> line 28", "| line 29",
  ]);
  for (let i = 0; i < 28; i++) {
    input.handleInput("\x1b[A");
    input.render(80);
  }
  assert.deepEqual(input.getCursor(), { line: 0, col: 6 });
  const lines = input.render(80);
  assert.ok(stripTerminalSequences(lines[0]!).startsWith("> line 0"));
  assert.ok(lines[0]!.includes(CURSOR_MARKER));
  assert.ok(lines.slice(1).every((line) => stripTerminalSequences(line).startsWith("| ")));
});

test("native typing, newline, paste, history, submission, and app shortcuts still work", () => {
  const input = editor();
  input.handleInput("h");
  input.handleInput("i");
  input.handleInput("\x1b[13;2u");
  input.handleInput("x");
  assert.equal(input.getText(), "hi\nx");
  input.setText("");
  input.handleInput("\x1b[200~one\ntwo\x1b[201~");
  assert.equal(input.getExpandedText(), "one\ntwo");
  let submitted: string | undefined;
  input.onSubmit = (text) => { submitted = text; };
  input.handleInput("\r");
  assert.equal(submitted, "one\ntwo");
  input.addToHistory("from history");
  input.setText("");
  input.render(80);
  input.handleInput("\x1b[A");
  assert.equal(input.getText(), "from history");
  let interrupted = false;
  input.onEscape = () => { interrupted = true; };
  input.handleInput("\x1b");
  assert.equal(interrupted, true);
});

test("mouse clicks account for the prompt and removed borders", () => {
  const input = editor();
  input.setText("hello 界 world\nsecond line");
  input.render(80);
  assert.equal(input.handleMouse(click(2, 0, 2))?.handled, true);
  assert.deepEqual(input.getCursor(), { line: 0, col: 0 });
  input.handleMouse(click(8, 0, 2));
  assert.deepEqual(input.getCursor(), { line: 0, col: 6 });
  input.handleMouse(click(5, 1, 2));
  assert.deepEqual(input.getCursor(), { line: 1, col: 3 });
  assert.deepEqual(plain(input).map((line) => line.trimEnd()), ["| hello 界 world", "> second line"]);
  for (const type of ["press", "drag", "release"] as const) {
    assert.equal(input.handleMouse({ ...click(5, 1, 2), type }), undefined);
  }
});

test("autocomplete keeps every option, removes both borders, and maps option clicks", async () => {
  const input = editor();
  input.focused = true;
  input.setAutocompleteProvider({
    async getSuggestions() {
      return { prefix: "/", items: [{ value: "/first", label: "/first" }, { value: "/second", label: "/second" }] };
    },
    applyCompletion(_lines, _line, _col, item) {
      return { lines: [item.value], cursorLine: 0, cursorCol: item.value.length };
    },
  });
  input.handleInput("/");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(input.isShowingAutocomplete(), true);
  const before = input.render(80);
  const saved = [...before];
  const lines = before.map(stripTerminalSequences);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.slice(1).map((line) => line.trimEnd()), ["→ /first", "  /second"]);
  assert.ok(before[0]!.includes(CURSOR_MARKER));
  assert.equal(visibleWidth(before[0]!.slice(0, before[0]!.indexOf(CURSOR_MARKER))), 3);
  assert.doesNotMatch(lines.join("\n"), /─|piutify:/);
  input.render(40);
  assert.deepEqual(before, saved);
  input.render(80);
  input.handleMouse(click(4, 2, 3));
  assert.equal(input.getText(), "/second");
  assert.equal(input.isShowingAutocomplete(), false);
  assert.equal(input.render(80).length, 1);
});

test("footer is a single bounded line with multiline statuses and Unicode", () => {
  for (const width of [0, 1, 2, 3, 8, 20, 80, 160]) {
    const lines = footerLine(dark.fg("dim", "persona\nsecond\tline"), dark.fg("muted", "界🙂 model\rhigh"), width);
    assert.equal(lines.length, width ? 1 : 0);
    for (const line of lines) {
      assert.doesNotMatch(line, /[\r\n\t]/);
      assert.ok(visibleWidth(line) <= width);
    }
  }
});

test("footer shimmer colors pass across text without changing content or terminal width", () => {
  const text = "project/src · model 界🙂";
  const first = footerShimmer(text, dark, 0);
  const next = footerShimmer(text, dark, 1);
  assert.equal(stripTerminalSequences(first), text);
  assert.equal(stripTerminalSequences(next), text);
  assert.equal(visibleWidth(first), visibleWidth(text));
  assert.notEqual(first, next);
  assert.ok(first.includes(dark.getFgAnsi("thinkingHigh")));
  assert.ok(next.includes(dark.getFgAnsi("thinkingHigh")));
});

test("thin cursor restores the prior hardware setting and default shape once", () => {
  for (const previous of [false, true]) {
    const writes: string[] = [];
    const settings: boolean[] = [];
    let hardware = previous;
    const tui = {
      terminal: { write: (value: string) => writes.push(value) },
      getShowHardwareCursor: () => hardware,
      setShowHardwareCursor(value: boolean) { hardware = value; settings.push(value); },
    } as unknown as TUI;
    const restore = installThinCursor(tui);
    assert.equal(hardware, true);
    assert.deepEqual(writes, ["\x1b[6 q"]);
    restore();
    restore();
    assert.equal(hardware, previous);
    assert.deepEqual(settings, [true, previous]);
    assert.deepEqual(writes, ["\x1b[6 q", "\x1b[0 q"]);
  }
});

test("terminal canvas restores reported defaults and is idempotent across theme changes", () => {
  const writes: string[] = [];
  const canvas = new TerminalCanvas({ write: (value: string) => { writes.push(value); } } as unknown as TUI["terminal"], {
    foreground: { r: 225, g: 226, b: 227 }, background: { r: 12, g: 13, b: 14 },
  });
  canvas.restore();
  assert.equal(writes.length, 0);
  canvas.apply(dark);
  assert.equal(writes.at(-1), "\x1b]10;#d4cedb\x07\x1b]11;#201e25\x07");
  canvas.apply(dark);
  assert.equal(writes.length, 1);
  canvas.apply(light);
  assert.equal(writes.length, 2);
  canvas.apply({ name: "system" } as Theme);
  assert.equal(writes.at(-1), "\x1b]10;#e1e2e3\x07\x1b]11;#0c0d0e\x07");
  canvas.restore();
  assert.equal(writes.length, 3);
  const unknown = new TerminalCanvas({ write: (value: string) => { writes.push(value); } } as unknown as TUI["terminal"], {});
  unknown.apply(dark);
  unknown.restore();
  assert.equal(writes.at(-1), "\x1b]110\x07\x1b]111\x07");
});

test("overlapping thin cursor installs and terminal canvases share one baseline", () => {
  const writes: string[] = [];
  const settings: boolean[] = [];
  let hardware = false;
  const tui = {
    terminal: { write: (value: string) => writes.push(value) },
    getShowHardwareCursor: () => hardware,
    setShowHardwareCursor(value: boolean) { hardware = value; settings.push(value); },
  } as unknown as TUI;
  const first = installThinCursor(tui);
  const second = installThinCursor(tui);
  assert.deepEqual(writes, ["\x1b[6 q"]);
  assert.equal(settings.length, 1);
  first();
  assert.equal(hardware, true);
  assert.deepEqual(writes, ["\x1b[6 q"]);
  second();
  assert.equal(hardware, false);
  assert.deepEqual(writes, ["\x1b[6 q", "\x1b[0 q"]);

  const terminalWrites: string[] = [];
  const terminal = { write: (value: string) => terminalWrites.push(value) } as unknown as TUI["terminal"];
  const original = { foreground: { r: 17, g: 34, b: 51 }, background: { r: 68, g: 85, b: 102 } };
  const lower = new TerminalCanvas(terminal, original);
  const upper = new TerminalCanvas(terminal, { foreground: { r: 1, g: 2, b: 3 }, background: { r: 4, g: 5, b: 6 } });
  lower.apply(dark);
  upper.apply(light);
  upper.restore();
  assert.equal(terminalWrites.at(-1), "\x1b]10;#d4cedb\x07\x1b]11;#201e25\x07");
  lower.restore();
  assert.equal(terminalWrites.at(-1), "\x1b]10;#112233\x07\x1b]11;#445566\x07");

  const lateWrites: string[] = [];
  const late = new TerminalCanvas({ write: (value: string) => lateWrites.push(value) } as unknown as TUI["terminal"], {});
  late.apply(dark);
  late.restore();
  late.setOriginal(original);
  assert.equal(lateWrites.at(-1), "\x1b]10;#112233\x07\x1b]11;#445566\x07");
});

test("real theme controller: native theme selection, reload, footer caching and shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const { root, restore } = await isolateAgentDir("piutify-test-");
  let manager = SessionManager.create(root, join(root, "sessions"));
  await mkdir(join(root, "golden-ratio"));
  const legacyConfig = { piutify: { palette: "dark", baseTheme: "dark", colorway: "ember-dark", colorwayBase: "system", centerConversation: "yes", conversationWidth: 0 } };
  await writeFile(join(root, "golden-ratio", "config.json"), JSON.stringify(legacyConfig));
  setRegisteredThemes([dark, light]);
  const handlers = new Map<string, ((...args: any[]) => any)[]>();
  const listeners = new Map<string, (value: any) => void>();
  const shortcuts = new Map<string, { handler: () => Promise<void> }>();
  let focused: (Component & { focused?: boolean }) | null = null;
  const writes: string[] = [];
  const notifications: boolean[] = [];
  let footer: (Component & { dispose?(): void }) | undefined;
  let header: Component | undefined;
  let input: PiutifyEditor | undefined;
  let factory: Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];
  let leaf = "initial";
  let usageCalls = 0;
  let workingVisible: boolean | undefined;
  let workingMessage: string | undefined;
  let thinkingIndicatorCalls = 0;
  let idle = true;
  let tuiRenders = 0;
  let showHardwareCursor = false;
  let unsubscribed = false;
  let contextActive = true;
  let terminalFailure = false;
  let widthInput: string | undefined;
  const widthPlaceholders: (string | undefined)[] = [];
  const errors: string[] = [];
  const nativeThinking = AssistantMessageComponent.prototype.updateContent;
  const nativePrompt: unknown = Reflect.get(UserMessageComponent.prototype, "rebuild");
  const statuses = new Map<string, string>();
  const original = { foreground: { r: 225, g: 226, b: 227 }, background: { r: 12, g: 13, b: 14 } };
  const slots = [new Container(), new Container(), new Container(), new Container(), new Container(), new Container(), new Container()] as const;
  slots[3].addChild(new Spacer(1));
  const viewport = createChatViewport({
    document: slots[0], pendingMessages: slots[1], status: slots[2], widgetsAbove: slots[3],
    editor: slots[4], widgetsBelow: slots[5], footer: slots[6],
  });
  const terminal = { columns: 160, rows: 24, write: (value: string) => writes.push(value) };
  const tui = {
    mode: "fullscreen", children: slots, layoutRoot: viewport.root,
    terminal,
    hasOverlay: () => false,
    setFocus(value: (Component & { focused?: boolean }) | null) {
      if (focused) focused.focused = false;
      focused = value;
      if (focused) focused.focused = true;
    },
    requestRender() { tuiRenders++; },
    getShowHardwareCursor: () => showHardwareCursor,
    setShowHardwareCursor(value: boolean) { showHardwareCursor = value; },
    invalidate() { footer?.invalidate(); input?.invalidate(); },
    queryTerminalColors: async () => {
      if (terminalFailure) throw new Error("terminal unavailable");
      return original;
    },
    onTerminalColorSchemeChange: () => () => {},
    setTerminalColorSchemeNotifications: (enabled: boolean) => notifications.push(enabled),
  } as unknown as TUI;
  const controller = new InteractiveThemeController(tui, {
    getSettingsManager: () => ({ getThemeSetting: () => "system" }) as any,
    initialThemeSetting: "system", showError: (message) => assert.fail(message), onChanged() {},
  });
  const ctx = new Proxy({
    mode: "tui", cwd: root, model: { id: "fixture", name: "Fixture", provider: "test", contextWindow: 128000 },
    sessionManager: {
      getSessionId: () => manager.getSessionId(), getLeafId: () => leaf,
      getBranch: () => manager.getBranch(), getEntries: () => manager.getEntries(),
      getSessionName: () => "fixture task", getSessionFile: () => manager.getSessionFile(), getSessionDir: () => manager.getSessionDir(),
    },
    isIdle: () => idle,
    getContextUsage() { usageCalls++; return { tokens: 42000, contextWindow: 128000, percent: 42 }; },
    ui: {
      get theme() { return theme; },
      setTheme() { assert.fail("piutify must leave theme selection to pi"); },
      getEditorComponent: () => factory,
      setEditorComponent(value: typeof factory) {
        factory = value;
        input = value?.(tui, getEditorTheme(), KeybindingsManager.create()) as PiutifyEditor | undefined;
        input?.setPaddingX(4);
        slots[4].clear();
        if (input) slots[4].addChild(input);
      },
      setHeader(value: any) { header = value(tui, theme); },
      setFooter(value: any) {
        footer = value(tui, theme, {
          onBranchChange: () => () => { unsubscribed = true; },
          getGitBranch: () => "main", getExtensionStatuses: () => statuses,
        });
        slots[6].clear();
        if (footer) slots[6].addChild(footer);
      },
      setWorkingVisible(value: boolean) { workingVisible = value; },
      setWorkingMessage(value: string) { workingMessage = value; },
      setWorkingIndicator() { thinkingIndicatorCalls++; }, setHiddenThinkingLabel() {},
      async select() { assert.fail("unexpected picker"); },
      async input(title: string, placeholder?: string) {
        assert.equal(title, "conversation width");
        widthPlaceholders.push(placeholder);
        return widthInput;
      },
      notify(message: string) { if (terminalFailure) errors.push(message); else assert.fail(message); },
    },
  }, {
    get(target, property, receiver) {
      assert.ok(contextActive, `stale context access: ${String(property)}`);
      return Reflect.get(target, property, receiver);
    },
  }) as unknown as ExtensionContext;
  const pi = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); };
    },
    events: {
      on: (name: string, listener: (value: any) => void) => listeners.set(name, listener),
      emit: (name: string, value: any) => { listeners.get(name)?.(value); },
    },
    registerToolRenderer() {},
    registerShortcut: (key: string, shortcut: { handler: () => Promise<void> }) => shortcuts.set(key, shortcut),
    getThinkingLevel() { assert.ok(contextActive, "stale pi access"); return "high"; },
    appendEntry(customType: string, data: unknown) {
      assert.ok(contextActive, "stale pi access");
      manager.appendCustomEntry(customType, data);
    },
  } as unknown as ExtensionAPI;
  const exitListeners = process.listenerCount("exit");
  const fire = async (event: string, payload: unknown = {}, context?: ExtensionContext): Promise<void> => {
    for (const handler of [...(handlers.get(event) ?? [])]) {
      const value = context === undefined ? handler(payload) : handler(payload, context);
      if (value instanceof Promise) await value;
    }
  };
  const load = (): void => {
    handlers.clear();
    piutify(pi);
  };
  try {
    load();
    await fire("session_start", { reason: "startup" }, ctx);
    const prompt = new UserMessageComponent("retained prompt");
    const thinking = new AssistantMessageComponent({
      role: "assistant", content: [{ type: "thinking", thinking: "retained thinking" }],
      api: "openai-responses", provider: "test", model: "fixture", timestamp: 1000, stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }, false);
    assert.match(plain(prompt).join("\n"), /1> retained prompt/);
    assert.match(plain(thinking).join("\n"), /retained thinking/);
    assert.equal(showHardwareCursor, true);
    assert.equal(writes.filter((value) => value === "\x1b[6 q").length, 1);
    assert.deepEqual(header!.render(80), []);
    assert.equal(input!.render(80).length, 1);
    assert.equal(workingVisible, false);
    assert.equal(workingMessage, undefined);
    assert.equal(thinkingIndicatorCalls, 0);
    assert.equal(controller.getThemeSelection(), "system", "startup ignores legacy piutify palette settings");
    assert.equal(process.listenerCount("exit"), exitListeners + 1);
    assert.ok(!writes.some((value) => value.startsWith("\x1b]10;")), "startup preserves the terminal canvas for other pi themes");
    controller.setThemeSetting("piutify-dark");
    await controller.waitForTerminalColors();
    assert.equal(theme.name, "piutify-dark");
    assert.ok(writes.some((value) => value.startsWith("\x1b]10;")), "native theme selection updates the terminal canvas");
    tui.setShowHardwareCursor(false);
    footer!.render(160);
    assert.equal(showHardwareCursor, true, "rendering restores the thin hardware cursor after pi reapplies runtime settings on reload");
    for (let i = 0; i < 20; i++) footer!.render(160);
    assert.ok(footer!.render(160)[0]!.includes(dark.getFgAnsi("dim")), "idle metadata uses a dimmer color than the input");
    assert.equal(usageCalls, 1);
    assert.match(plain(footer!, 160)[0]!, /piutify-test-[^ ]+ · main[\s\S]*Fixture · high · 42,000\/128,000 ctx/);
    assert.doesNotMatch(plain(footer!, 160)[0]!, /commands|cancel|newline|more|ctrl|shift|esc/);
    idle = false;
    const renderCount = tuiRenders;
    t.mock.timers.tick(80);
    assert.ok(tuiRenders > renderCount, "the footer shimmer requests renders while thinking");
    idle = true;
    const dock = (viewport.root as Container).children[1]!;
    const composed = plain(dock, 160).map((line) => line.trimEnd());
    assert.equal(composed.length, 2, "the composed dock has one prompt row and one metadata row");
    assert.equal(composed[0], ">");
    assert.match(composed[1]!, /Fixture · high · 42,000\/128,000 ctx/);
    leaf = "next";
    footer!.render(160);
    assert.equal(usageCalls, 2);
    await fire("model_select", { model: { id: "new", name: "New", provider: "test" } });
    assert.match(plain(footer!, 160)[0]!, /New/);
    assert.equal(usageCalls, 3);
    statuses.set("persona", "worker\nsecond line");
    assert.doesNotMatch(footer!.render(160)[0]!, /\n/);
    const items: SettingsItem[] = [];
    listeners.get(SETTINGS)!(items);
    assert.ok(!items.some((item) => item.id === "piutify.palette"));
    controller.setThemeSetting("system");
    await controller.waitForTerminalColors();
    assert.equal(controller.getThemeSelection(), "system");
    assert.equal(notifications.at(-1), true);
    assert.equal(writes.at(-1), "\x1b]10;#e1e2e3\x07\x1b]11;#0c0d0e\x07");
    controller.setThemeSetting("piutify-light");
    await controller.waitForTerminalColors();
    assert.equal(theme.name, "piutify-light");
    const stored = JSON.parse(await readFile(join(root, "golden-ratio", "config.json"), "utf8"));
    assert.deepEqual(stored, legacyConfig, "theme selection does not write golden-ratio config");
    prompt.invalidate();
    assert.ok(prompt.render(80)[0]!.includes(light.getFgAnsi("success")), "retained prompts follow live palette changes");
    slots[0].addChild(new Text("transcript", 0, 0));
    slots[1].addChild(new Text("pending", 0, 0));
    const columnLines = (component: Component, width = 160) => plain(component, width).map((line) => line.trimEnd());
    const centerSetting = items.find((item) => item.id === "piutify.center")!;
    const widthSetting = items.find((item) => item.id === "piutify.width")!;
    assert.equal(centerSetting.label, "center conversation off");
    assert.equal(widthSetting.label, "conversation width 100", "invalid stored widths use the default");
    assert.deepEqual(columnLines(slots[0]), ["transcript"]);
    await centerSetting.open(ctx as ExtensionCommandContext);
    assert.deepEqual(columnLines(slots[0]), [" ".repeat(30) + "transcript"]);
    assert.deepEqual(columnLines(slots[1]), [" ".repeat(30) + "pending"]);
    await widthSetting.run!("80", ctx as ExtensionCommandContext);
    assert.deepEqual(columnLines(slots[0]), [" ".repeat(40) + "transcript"]);
    for (const invalid of ["0", "-1", "12.5", "Infinity", "NaN", ""]) {
      await assert.rejects(widthSetting.run!(invalid, ctx as ExtensionCommandContext), /positive whole number/);
    }
    await widthSetting.open(ctx as ExtensionCommandContext);
    assert.deepEqual(columnLines(slots[0]), [" ".repeat(40) + "transcript"], "cancelling keeps the width");
    widthInput = "72";
    await widthSetting.open(ctx as ExtensionCommandContext);
    assert.deepEqual(widthPlaceholders, ["80", "80"]);
    assert.deepEqual(columnLines(slots[0]), [" ".repeat(44) + "transcript"]);
    assert.deepEqual(columnLines(slots[0], 60), ["transcript"], "narrow terminals use all available columns");
    await centerSetting.run!("off", ctx as ExtensionCommandContext);
    assert.deepEqual(columnLines(slots[0]), ["transcript"]);
    await centerSetting.run!("on", ctx as ExtensionCommandContext);
    const updatedItems: SettingsItem[] = [];
    listeners.get(SETTINGS)!(updatedItems);
    assert.equal(updatedItems.find((item) => item.id === "piutify.center")!.label, "center conversation on");
    assert.equal(updatedItems.find((item) => item.id === "piutify.width")!.label, "conversation width 72");
    assert.deepEqual(JSON.parse(await readFile(join(root, "golden-ratio", "config.json"), "utf8")), {
      piutify: { sidebar: false, centerConversation: true, conversationWidth: 72, minimalPrompt: true, toolPreviews: true },
    }, "conversation settings canonicalize piutify options");
    slots[1].clear();
    const sidebarSetting = items.find((item) => item.id === "piutify.sidebar")!;
    await sidebarSetting.open(ctx as ExtensionCommandContext);
    assert.deepEqual(footer!.render(160), [], "enabled sidebar removes the entire footer");
    assert.equal(plain(dock, 160).length, 1, "the input dock has no footer row");
    await shortcuts.get("ctrl+shift+b")!.handler();
    const side = focused!;
    const sideLines = plain(side, 32);
    assert.match(sideLines[0]!, /piutify-test-/);
    assert.equal(sideLines[2]!.trim(), "");
    assert.ok(sideLines.every((line) => !line.includes("│")));
    assert.match(sideLines[3]!, /New\s+high/);
    assert.match(sideLines[4]!, /42\.0% \(42,000\) \$0/);
    assert.equal(side.render(32), side.render(32), "unchanged sidebar frames reuse output");
    const sidebarUsageCalls = usageCalls;
    const sidebarRenderCount = tuiRenders;
    idle = false;
    t.mock.timers.tick(80);
    assert.equal(tuiRenders, sidebarRenderCount, "the footer shimmer does not animate a hidden footer");
    footer!.render(160);
    side.render(32);
    assert.equal(usageCalls, sidebarUsageCalls, "sidebar frames do not rescan context usage");
    idle = true;
    terminal.columns = 99;
    assert.equal(footer!.render(99).length, 1, "narrow windows restore the footer while the sidebar setting stays enabled");
    const narrowItems: SettingsItem[] = [];
    listeners.get(SETTINGS)!(narrowItems);
    assert.equal(narrowItems.find((item) => item.id === "piutify.sidebar")!.label, "sidebar on · needs 100+ columns",
      "the setting label reports the width requirement instead of claiming a hidden sidebar is on");
    assert.equal(focused, input, "shrinking the window returns sidebar focus to the editor");
    await shortcuts.get("ctrl+shift+b")!.handler();
    assert.equal(focused, input, "a hidden sidebar cannot capture keyboard input");
    terminal.columns = 100;
    assert.deepEqual(footer!.render(75), [], "the breakpoint uses the terminal width, not the reduced chat width");
    assert.match(plain(side, 25)[4]!, /42\.0% \(42,000\) \$0/, "sidebar metadata returns when the window grows");
    terminal.columns = 160;
    await sidebarSetting.open(ctx as ExtensionCommandContext);
    assert.ok(footer!.render(160).length, "disabling the sidebar restores the footer");
    await sidebarSetting.open(ctx as ExtensionCommandContext);
    assert.deepEqual(footer!.render(160), []);
    assert.match(plain(side, 32)[4]!, /42\.0%/, "re-enabling preserves metadata with unchanged session data");
    const firstPrompt = manager.appendMessage({ role: "user", content: "first iteration", timestamp: Date.now() });
    idle = false;
    await fire("agent_start", {}, ctx);
    await fire("turn_start", {}, ctx);
    const workingFrame = side.render(28);
    const workingLines = [...workingFrame];
    assert.equal(stripTerminalSequences(workingFrame.at(-1)!).trim(), "===");
    const animationRenders = tuiRenders;
    const animationUsage = usageCalls;
    t.mock.timers.tick(80);
    assert.ok(tuiRenders > animationRenders, "the visible sidebar animates while the agent works");
    assert.notEqual(side.render(28).at(-1), workingFrame.at(-1), "the spinner moves across the bottom row");
    assert.deepEqual(workingFrame, workingLines, "animation does not mutate earlier frames");
    assert.equal(usageCalls, animationUsage, "animation does not rescan session usage");
    t.mock.timers.tick(2920);
    await fire("agent_start", {}, ctx);
    await fire("turn_start", {}, ctx);
    await fire("message_end", { message: { role: "assistant", stopReason: "stop" } }, ctx);
    idle = true;
    await fire("agent_settled", { aborted: false }, ctx);
    assert.match(plain(side, 28)[1]!, /^ 3s\s+2 turns$/, "automatic continuations retain the run timer and cumulative turns");
    assert.equal(visibleWidth(plain(side, 28)[1]!), 28);
    assert.ok(side.render(32).some((line) => line.includes(light.getFgAnsi("success")) && stripTerminalSequences(line).includes("fixture task")));
    assert.equal(plain(side, 28).at(-1)!.trim(), "", "successful completion clears the spinner");
    const settledRenders = tuiRenders;
    t.mock.timers.tick(80);
    assert.equal(tuiRenders, settledRenders, "idle sidebars do not animate");
    t.mock.timers.tick(50_000);
    idle = false;
    await fire("agent_start", {}, ctx);
    assert.match(plain(side, 28)[1]!, /^ 3s\s+2 turns$/, "a new iteration keeps prior work without adding idle time");
    await fire("turn_start", {}, ctx);
    t.mock.timers.tick(2000);
    await fire("message_end", { message: { role: "assistant", stopReason: "error" } }, ctx);
    assert.equal(plain(side, 28).at(-1)!.trim(), "===");
    idle = true;
    await fire("agent_settled", { aborted: false }, ctx);
    assert.match(plain(side, 28)[1]!, /^ 5s\s+3 turns$/, "failed iterations add to the session totals");
    assert.equal(plain(side, 28).at(-1)!.trim(), "", "failed completion also clears the spinner");
    const snapshots = manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "piutify.session-metrics");
    assert.equal(snapshots.length, 2, "totals are checkpointed once per settled run");
    await fire("session_shutdown", { reason: "reload" }, ctx);
    assert.equal(manager.getEntries().length, 3, "shutdown after settlement does not append or count the run twice");
    for (const component of slots.slice(0, 2)) {
      assert.equal(component.render, Container.prototype.render);
      assert.equal(component.handleMouse, Container.prototype.handleMouse);
    }
    assert.deepEqual(side.render(32), [], "retained sidebar stops rendering before context replacement");
    contextActive = false;
    assert.equal(process.listenerCount("exit"), exitListeners);
    assert.equal(showHardwareCursor, false);
    assert.deepEqual(footer!.render(160), [], "the outgoing footer does not access the stale runtime");
    const stoppedRenderCount = tuiRenders;
    idle = false;
    t.mock.timers.tick(80);
    assert.equal(tuiRenders, stoppedRenderCount, "shutdown stops the footer timer before host disposal");
    footer!.dispose?.();
    assert.equal(unsubscribed, true);
    assert.equal(showHardwareCursor, false, "the outgoing footer must not re-enable the cursor after shutdown");
    assert.deepEqual(writes.slice(-2), ["\x1b[0 q", "\x1b]10;#e1e2e3\x07\x1b]11;#0c0d0e\x07"]);
    assert.equal(factory, undefined, "shutdown restores the host editor override");
    assert.equal(input, undefined);
    for (const width of [40, 80, 120]) {
      prompt.invalidate();
      thinking.invalidate();
      assert.deepEqual(prompt.render(width), new UserMessageComponent("retained prompt").render(width), "shutdown restores native user prompt rendering");
      assert.match(plain(thinking, width).join("\n"), /retained thinking/);
    }
    contextActive = true;
    manager = SessionManager.open(manager.getSessionFile()!, join(root, "sessions"));
    manager.branch(firstPrompt);
    manager.appendThinkingLevelChange("high");
    idle = true;
    load();
    await fire("session_start", { reason: "reload" }, ctx);
    assert.equal(controller.getThemeSelection(), "piutify-light", "reload preserves pi's theme selection over legacy config");
    assert.deepEqual(columnLines(slots[0]), [" ".repeat(44) + "transcript"], "reload restores the saved column toggle and width");
    await shortcuts.get("ctrl+shift+b")!.handler();
    const resumedSide = focused;
    assert.match(plain(resumedSide, 28)[1]!, /^ 5s\s+3 turns$/, "reload restores full-session totals even from another branch");
    t.mock.timers.tick(60_000);
    assert.match(plain(resumedSide, 28)[1]!, /^ 5s\s+3 turns$/, "resumed idle time does not extend working time");
    idle = false;
    await fire("agent_start", {}, ctx);
    await fire("turn_start", {}, ctx);
    t.mock.timers.tick(1000);
    idle = true;
    await fire("agent_settled", { aborted: true }, ctx);
    assert.match(plain(resumedSide, 28)[1]!, /^ 6s\s+4 turns$/, "aborted iterations also accumulate after reload");
    await fire("session_shutdown", { reason: "reload" }, ctx);
    terminalFailure = true;
    load();
    await fire("session_start", { reason: "reload" }, ctx);
    assert.deepEqual(errors, ["piutify: Error: terminal unavailable"]);
    assert.equal(AssistantMessageComponent.prototype.updateContent, nativeThinking);
    assert.equal(Reflect.get(UserMessageComponent.prototype, "rebuild"), nativePrompt);
    assert.equal(showHardwareCursor, false);
    assert.equal(process.listenerCount("exit"), exitListeners);
    contextActive = false;
    assert.deepEqual(footer!.render(160), []);
    const failedRenderCount = tuiRenders;
    idle = false;
    t.mock.timers.tick(80);
    assert.equal(tuiRenders, failedRenderCount, "failed startup also stops the footer timer");
  } finally {
    await fire("session_shutdown", { reason: "quit" }, ctx);
    footer = undefined;
    controller.dispose();
    setRegisteredThemes([]);
    initTheme("dark");
    await restore();
  }
});


type FactListener = (event: unknown, ctx?: unknown) => unknown;
type ServiceInternals = {
  projects: {
    read(): Promise<SidebarProject[]>;
    viewed(session: { id: string; completion: string; state: "done" }): Promise<void>;
    update(state: string | undefined, ctx: ExtensionContext): Promise<void>;
    close(): Promise<void>;
  };
  project: { rows: SidebarProject[]; signature: string; polling: boolean };
  activeTui?: { terminal: { columns: number }; requestRender(): void };
  config: { cached(): { sidebar: boolean } };
  actionOptions: { onViewed?: (session: { id: string; completion: string; state: "done" }) => void };
  pollProjects(): Promise<void>;
};

function nonTuiContext(root: string, id: string): ExtensionContext {
  return {
    mode: "non-tui",
    cwd: root,
    sessionManager: {
      getSessionId: () => id,
      getSessionName: () => id,
      getSessionFile: () => join(root, `${id}.jsonl`),
      getSessionDir: () => "",
      getLeafId: () => null,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: { theme: undefined, notify() {} },
  } as unknown as ExtensionContext;
}

async function serviceFixture(t: TestContext) {
  const { root, restore } = await isolateAgentDir("piutify-service-");
  await mkdir(join(root, "golden-ratio"), { recursive: true });
  await writeFile(join(root, "golden-ratio", "config.json"), JSON.stringify({ piutify: { sidebar: true } }));
  const listeners = new Map<string, FactListener[]>();
  const identity = { key: `id:fixture`, generation: 1 };
  const facts = {
    on(type: string, listener: FactListener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
      return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
    },
    identity: () => identity,
    isCurrent: (value: unknown) => value === identity,
    snapshot: () => ({ tracking: true, working: false, elapsedMs: 0, turns: 0, model: undefined, thinking: "" }),
  } as unknown as SessionFacts;
  const pi = {
    events: { on() {}, emit() {} },
    on: () => () => {},
    registerToolRenderer() {},
    registerShortcut() {},
    getThinkingLevel: () => "off",
    appendEntry() {},
  } as unknown as ExtensionAPI;
  const service = new SessionService(pi, facts);
  t.after(async () => { await service.dispose(); await restore(); });
  const emit = async (type: string, event: unknown): Promise<void> => {
    for (const listener of [...(listeners.get(type) ?? [])]) await listener(event);
  };
  return { root, service, emit };
}

test("non-TUI startup loads config and cleans the previous session before entering", async (t) => {
  const { root, service } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const originalClose = internals.projects.close.bind(internals.projects);
  let closes = 0;
  internals.projects.close = () => { closes++; return originalClose(); };
  const first = nonTuiContext(root, "first");
  await service.start(first);
  assert.equal(internals.config.cached().sidebar, true);
  await internals.projects.update("running", first);
  const sessions = join(root, "golden-ratio", "piutify", "sessions");
  const records = async () => Promise.all((await readdir(sessions)).filter((name) => name.endsWith(".json"))
    .map(async (name) => JSON.parse(await readFile(join(sessions, name), "utf8")) as { id: string; running?: string }));
  assert.ok((await records()).some((record) => record.id === `${process.pid}:first` && record.running));
  await service.start(nonTuiContext(root, "second"));
  assert.equal(closes, 1);
  const firstRecord = (await records()).find((record) => record.id === `${process.pid}:first`);
  assert.equal(firstRecord?.running, undefined);
});

test("stale project polls and viewed completions do not publish after a session switch", async (t) => {
  const { root, service } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  await service.start(nonTuiContext(root, "first"));
  internals.activeTui = { terminal: { columns: 160 }, requestRender() {} };
  let readCalls = 0;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => { readStarted = resolve; });
  let finishRead!: (rows: SidebarProject[]) => void;
  internals.projects.read = () => {
    readCalls++;
    readStarted();
    return new Promise<SidebarProject[]>((resolve) => { finishRead = resolve; });
  };
  const poll = internals.pollProjects();
  await started;
  let switched = false;
  const switching = service.start(nonTuiContext(root, "second")).then(() => { switched = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(switched, false, "session cleanup waits for the pending poll");
  finishRead([{ cwd: root, updatedAt: 1, sessions: [{ id: `${process.pid}:first`, cwd: root, name: "first", state: "done", updatedAt: 1 }] }]);
  await poll;
  await switching;
  assert.deepEqual(internals.project.rows, [], "the old session poll result is ignored");
  assert.equal(internals.project.polling, false);
  internals.activeTui = { terminal: { columns: 160 }, requestRender() {} };
  let finishViewed!: () => void;
  internals.projects.viewed = () => new Promise<void>((resolve) => { finishViewed = resolve; });
  internals.projects.read = () => { readCalls++; return Promise.resolve([]); };
  const beforeViewed = readCalls;
  internals.actionOptions.onViewed?.({ id: `${process.pid}:second`, completion: "done-1", state: "done" });
  await service.start(nonTuiContext(root, "third"));
  internals.activeTui = { terminal: { columns: 160 }, requestRender() {} };
  finishViewed();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(readCalls, beforeViewed, "a stale viewed completion does not poll the next session");
});

test("stale settled agent completions do not refresh or poll the next session", async (t) => {
  const { root, service, emit } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const first = nonTuiContext(root, "first");
  await service.start(first);
  let finishUpdate!: () => void;
  internals.projects.update = () => new Promise<void>((resolve) => { finishUpdate = resolve; });
  let readCalls = 0;
  let renders = 0;
  internals.activeTui = { terminal: { columns: 160 }, requestRender() { renders++; } };
  internals.projects.read = () => { readCalls++; return Promise.resolve([]); };
  const settled = emit("agent_settled", { outcome: "done", aborted: false, checkpoint: false, ctx: first });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.start(nonTuiContext(root, "second"));
  internals.activeTui = { terminal: { columns: 160 }, requestRender() { renders++; } };
  finishUpdate();
  await settled;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(readCalls, 0);
  assert.equal(renders, 0);
});
