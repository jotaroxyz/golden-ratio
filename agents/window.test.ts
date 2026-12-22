import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, SessionManager, type ExtensionCommandContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, TuiAltScreen, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { MockTerminal } from "../tests/mock-terminal.ts";
import { SubagentsWindow } from "./window.ts";
import { pickPersona } from "./picker.ts";
import type { Child, Subagents } from "./subagents.ts";
import type { Persona } from "./personas.ts";

initTheme("dark", false);
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const keysFor = (actions: Record<string, KeyId>) => ({
  matches: (data: string, action: string) => {
    const key = actions[action];
    return key !== undefined && matchesKey(data, key);
  },
}) as unknown as KeybindingsManager;

const OSC52 = "\x1b]52;c;";
const copiedTexts = (writes: string[]) => writes.flatMap((write) => {
  const start = write.indexOf(OSC52);
  if (start < 0) return [];
  const begin = start + OSC52.length;
  const end = write.indexOf("\x07", begin);
  return end < 0 ? [] : [Buffer.from(write.slice(begin, end), "base64").toString("utf8")];
});

function makeChild(id: string, messages: string[]): Child {
  const manager = SessionManager.inMemory("/work");
  for (const text of messages) manager.appendMessage({ role: "user", content: text, timestamp: 1 });
  return {
    id, persona: { name: "worker" }, status: "done", revision: 1,
    manager, streaming: undefined, error: undefined, run: undefined,
  } as unknown as Child;
}

function fixture(messages: string[]) {
  const child = makeChild("a", messages);
  let children = [child];
  const resumeCalls: { child: Child; text: string }[] = [];
  const interruptCalls: Child[] = [];
  const agents = {
    list: () => children,
    subscribe: () => () => {},
    resume: async (target: Child, text: string) => { resumeCalls.push({ child: target, text }); return {}; },
    interrupt: async (target: Child) => { interruptCalls.push(target); },
  } as unknown as Subagents;
  return {
    agents, child, resumeCalls, interruptCalls,
    setChildren: (next: Child[]) => { children = next; },
  };
}

test("subagent transcript is mouse-copyable and keeps click focus in fullscreen", async (t) => {
  const { agents } = fixture(["alpha beta gamma", "second line"]);
  const terminal = new MockTerminal();
  terminal.columns = 100;
  terminal.rows = 20;
  const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
  tui.start();
  t.after(() => tui.stop());
  const window = new SubagentsWindow(agents, tui, theme, keysFor({ "app.message.copy": "ctrl+x" }), () => {}, true);
  t.after(() => window.dispose());
  tui.showOverlay(window, { anchor: "center", width: "94%", maxHeight: "90%" });
  tui.renderNow();
  const lines = tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
  const row = lines.findIndex((line) => line.includes("alpha beta gamma"));
  assert.ok(row >= 0, "the transcript should render in the overlay");
  const col = lines[row]!.indexOf("alpha");
  const end = col + "alpha beta gamma".length - 1;

  terminal.input(`\x1b[<0;${col + 1};${row + 1}M`);
  terminal.input(`\x1b[<32;${end + 1};${row + 1}M`);
  terminal.input(`\x1b[<0;${end + 1};${row + 1}m`);
  assert.equal(tui.hasActiveSelection(), true, "dragging over subagent text must select it");
  assert.deepEqual(copiedTexts(terminal.writes), [], "copyOnSelect off leaves copying to the copy keybinding");

  terminal.input("\x18");
  await Promise.resolve();
  assert.deepEqual(copiedTexts(terminal.writes), ["alpha beta gamma"]);

  const clickRow = lines.findIndex((line) => line.includes("second line"));
  const clickCol = lines[clickRow]!.indexOf("second line");
  terminal.input(`\x1b[<0;${clickCol + 1};${clickRow + 1}M`);
  terminal.input(`\x1b[<0;${clickCol + 1};${clickRow + 1}m`);
  assert.equal(Reflect.get(window, "rightFocus"), true, "a plain click still focuses the transcript pane");
});

test("clipboard failures stay in the window instead of becoming unhandled rejections", async (t) => {
  const { agents } = fixture(["alpha beta gamma"]);
  const terminal = new MockTerminal();
  terminal.columns = 100;
  terminal.rows = 20;
  const tui = new TuiAltScreen(terminal, false, undefined, {
    copyOnSelect: false,
    copySelection: async () => { throw new Error("clipboard unavailable"); },
  });
  tui.start();
  t.after(() => tui.stop());
  const window = new SubagentsWindow(agents, tui, theme, keysFor({ "app.message.copy": "ctrl+x" }), () => {}, true);
  t.after(() => window.dispose());
  tui.showOverlay(window, { anchor: "center", width: "94%", maxHeight: "90%" });
  tui.renderNow();
  const lines = tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
  const row = lines.findIndex((line) => line.includes("alpha beta gamma"));
  assert.ok(row >= 0);
  const col = lines[row]!.indexOf("alpha");
  const end = col + "alpha beta gamma".length - 1;
  terminal.input(`\x1b[<0;${col + 1};${row + 1}M`);
  terminal.input(`\x1b[<32;${end + 1};${row + 1}M`);
  terminal.input(`\x1b[<0;${end + 1};${row + 1}m`);
  terminal.input("\x18");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(String(Reflect.get(window, "error")), /clipboard unavailable/);
});

test("subagent transcript auto-copies the selection on drag release", async (t) => {
  const { agents } = fixture(["alpha beta gamma"]);
  const terminal = new MockTerminal();
  terminal.columns = 100;
  terminal.rows = 20;
  const tui = new TuiAltScreen(terminal);
  tui.start();
  t.after(() => tui.stop());
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  t.after(() => window.dispose());
  tui.showOverlay(window, { anchor: "center", width: "94%", maxHeight: "90%" });
  tui.renderNow();
  const lines = tui.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
  const row = lines.findIndex((line) => line.includes("alpha beta gamma"));
  const col = lines[row]!.indexOf("alpha");
  const end = col + "alpha beta gamma".length - 1;
  terminal.input(`\x1b[<0;${col + 1};${row + 1}M`);
  terminal.input(`\x1b[<32;${end + 1};${row + 1}M`);
  terminal.input(`\x1b[<0;${end + 1};${row + 1}m`);
  await Promise.resolve();
  assert.deepEqual(copiedTexts(terminal.writes), ["alpha beta gamma"], "drag release should copy the selected text");
});

test("malformed persisted transcript entries stay contained inside the subagent window", () => {
  const { agents, child } = fixture(["survives"]);
  child.manager.appendMessage({ role: "assistant", content: "broken", timestamp: 1 } as never);
  child.manager.appendMessage({
    role: "assistant",
    content: [null, { type: "text", text: "valid text" }, { type: "toolCall", id: 5, name: "bash" }, { type: "thinking", thinking: 7 }],
    timestamp: 1,
  } as never);
  const tui = { terminal: { rows: 20 }, requestRender() { throw new Error("closed"); } } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    let lines: string[] = [];
    assert.doesNotThrow(() => { lines = window.render(100); });
    assert.match(lines.join("\n"), /valid text/);
    assert.doesNotThrow(() => window.handleInput("\x1b[B"));
    assert.doesNotThrow(() => window.handleMouse({ x: 1, y: 1, type: "click", button: "left" } as never));
    assert.doesNotThrow(() => window.invalidate());
  } finally {
    window.dispose();
  }
});

test("page up and page down move through the subagent transcript by half a page", () => {
  const { agents } = fixture(Array.from({ length: 80 }, (_, index) => `line ${index}`));
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({ "tui.select.cancel": "escape" }), () => {}, true);
  try {
    window.render(100);
    const pageSize = Reflect.get(window, "pageSize") as number;
    const step = Math.max(1, Math.floor(pageSize / 2));
    assert.ok(pageSize > 1);
    assert.ok(step < pageSize, "a page key must move less than a full page");
    window.handleInput("\x1b[H");
    window.render(100);
    assert.equal(Reflect.get(window, "scroll"), 0);
    window.handleInput("\x1b[6~");
    window.render(100);
    assert.equal(Reflect.get(window, "scroll"), step);
    window.handleInput("\x1b[5~");
    window.render(100);
    assert.equal(Reflect.get(window, "scroll"), 0);
  } finally {
    window.dispose();
  }
});

test("subagent window resolves the live replacement for transcript, resume, and interrupt", async () => {
  const { agents, setChildren, resumeCalls, interruptCalls } = fixture(["stale transcript"]);
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    assert.match(window.render(100).join("\n"), /stale transcript/);
    const replacement = makeChild("a", ["fresh transcript"]);
    setChildren([replacement]);
    const lines = window.render(100).join("\n");
    assert.match(lines, /fresh transcript/);
    assert.doesNotMatch(lines, /stale transcript/);

    window.handleInput("r");
    for (const char of "continue") window.handleInput(char);
    window.handleInput("\r");
    await Promise.resolve();
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0]?.child, replacement);

    replacement.run = { result: Promise.resolve(undefined as never), cancel: async () => {} };
    window.render(100);
    window.handleInput("i");
    await Promise.resolve();
    assert.equal(interruptCalls.at(-1), replacement);
  } finally {
    window.dispose();
  }
});

test("resume input cancels on selection change instead of resuming the previous child", async () => {
  const { agents, child, resumeCalls, setChildren } = fixture(["alpha transcript"]);
  const second = makeChild("b", ["beta transcript"]);
  setChildren([child, second]);
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    window.handleInput("r");
    for (const char of "draft") window.handleInput(char);
    assert.equal(window.handleMouse({ x: 1, y: 2, type: "click", button: "left" } as never)?.handled, true);
    assert.equal(Reflect.get(window, "input"), undefined);
    assert.equal(Reflect.get(window, "selectedId"), "b");
    window.handleInput("\r");
    await Promise.resolve();
    assert.deepEqual(resumeCalls, []);
  } finally {
    window.dispose();
  }
});

test("resume input cancels on child list changes and empty lists never submit stale targets", async () => {
  const { agents, child, resumeCalls, setChildren } = fixture(["alpha transcript"]);
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    window.handleInput("r");
    for (const char of "draft") window.handleInput(char);
    setChildren([child, makeChild("b", ["beta transcript"])]);
    window.render(100);
    assert.equal(Reflect.get(window, "input"), undefined);
    window.handleInput("\r");
    await Promise.resolve();
    assert.deepEqual(resumeCalls, []);

    window.handleInput("r");
    window.handleInput("x");
    setChildren([]);
    const lines = window.render(100);
    assert.equal(Reflect.get(window, "input"), undefined);
    assert.match(lines.at(-1) ?? "", /esc close/);
    window.handleInput("\r");
    await Promise.resolve();
    assert.deepEqual(resumeCalls, []);
  } finally {
    window.dispose();
  }
});

test("subagent window fits the overlay budget and keeps its footer on short terminals", () => {
  const { agents, setChildren } = fixture(["alpha", "beta"]);
  for (const rows of [4, 5, 6, 8, 10]) {
    const tui = { terminal: { rows }, requestRender() {} } as unknown as TUI;
    const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
    try {
      const budget = Math.max(1, Math.min(rows, Math.floor((rows * 90) / 100)));
      const normal = window.render(100);
      assert.ok(normal.length <= budget, `rows=${rows}: ${normal.length} > ${budget}`);
      assert.match(normal.at(-1) ?? "", /esc close/);
      window.handleInput("r");
      const editing = window.render(100);
      assert.ok(editing.length <= budget, `input rows=${rows}: ${editing.length} > ${budget}`);
      assert.match(editing.join("\n"), /resume a/);
      assert.match(editing.join("\n"), /esc cancel/);
      setChildren([]);
      const empty = window.render(100);
      assert.ok(empty.length <= budget, `empty rows=${rows}: ${empty.length} > ${budget}`);
      assert.match(empty.at(-1) ?? "", /esc close/);
    } finally {
      window.dispose();
    }
    setChildren([makeChild("a", ["alpha", "beta"])]);
  }
});

test("persona picker fits the overlay budget and keeps its footer on short terminals", () => {
  const personas: Persona[] = Array.from({ length: 20 }, (_, index) => ({
    name: `persona-${index}`,
    description: `description ${index} `.repeat(30).trim(),
    mode: "subagent",
    prompt: "",
    tools: null,
    bash: null,
  }));
  let factory: ((tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: string | undefined) => void) => { render(width: number): string[] }) | undefined;
  const ctx = {
    mode: "tui",
    ui: {
      custom: (next: typeof factory) => {
        factory = next;
        return new Promise(() => {});
      },
    },
  } as unknown as ExtensionCommandContext;
  const keys = {
    getKeys: (action: string) => action === "tui.select.confirm" ? ["enter"] : ["escape"],
  } as unknown as KeybindingsManager;
  for (const rows of [1, 2, 3, 4, 6, 8, 10, 20]) {
    const tui = { terminal: { rows }, requestRender() {} } as unknown as TUI;
    void pickPersona(ctx, personas, "persona-0");
    assert.ok(factory);
    const component = factory(tui, theme, keys, () => {});
    const budget = Math.max(1, Math.min(rows, Math.floor((rows * 85) / 100)));
    const lines = component.render(80);
    assert.ok(lines.length <= budget, `rows=${rows}: ${lines.length} > ${budget}`);
    assert.match(stripTerminalSequences(lines.at(-1) ?? ""), /cancel/);
  }
});

test("page down past the bottom re-enables follow instead of rendering blank rows", () => {
  const { agents } = fixture(Array.from({ length: 80 }, (_, index) => `line ${index}`));
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    window.handleInput("\x1b[5~");
    window.render(100);
    assert.equal(Reflect.get(window, "follow"), false);
    window.handleInput("\x1b[6~");
    window.render(100);
    assert.equal(Reflect.get(window, "follow"), true, "scrolling down to the bottom should resume follow");
    const total = Reflect.get(window, "scroll") as number;
    assert.ok(total > 0);
    assert.match(window.render(100).join("\n"), /line 79/);
  } finally {
    window.dispose();
  }
});

test("short transcripts stay following when scrolled upward", () => {
  const { agents } = fixture(["only line"]);
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    window.handleInput("\x1b[5~");
    window.render(100);
    assert.equal(Reflect.get(window, "follow"), true);
    assert.equal(Reflect.get(window, "scroll"), 0);
    assert.match(window.render(100).join("\n"), /only line/);
  } finally {
    window.dispose();
  }
});

test("trailing error lines cannot strand a scrolled transcript with a short page", () => {
  const { agents, child } = fixture(Array.from({ length: 80 }, (_, index) => `line ${index}`));
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    window.handleInput("\x1b[5~");
    window.render(100);
    child.error = "extension diagnostics";
    window.handleInput("\x1b[6~");
    const lines = window.render(100);
    const pageSize = Reflect.get(window, "pageSize") as number;
    const inner = 98;
    const leftWidth = Reflect.get(window, "leftWidth") as number;
    const textWidth = Math.max(1, Math.max(1, inner - leftWidth - 1) - 3);
    const cache = Reflect.get(window, "transcripts").get("a");
    const view = Reflect.get(window, "renderViewport").call(window, cache, child, textWidth, pageSize);
    assert.equal(view.lines.length, pageSize, "the scrolled viewport must stay full");
    assert.match(lines.join("\n"), /line 79/);
  } finally {
    window.dispose();
  }
});

test("branch rewrites invalidate the transcript cache even at the same branch length", () => {
  const child = makeChild("a", []);
  const first = child.manager.appendMessage({ role: "user", content: "first branch", timestamp: 1 });
  child.manager.appendMessage({ role: "user", content: "old second", timestamp: 1 });
  const { agents, setChildren } = fixture([]);
  setChildren([child]);
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    assert.match(window.render(100).join("\n"), /old second/);
    child.manager.branch(first);
    child.manager.appendMessage({ role: "user", content: "new second", timestamp: 1 });
    child.revision++;
    const lines = window.render(100).join("\n");
    assert.match(lines, /first branch/);
    assert.match(lines, /new second/);
    assert.doesNotMatch(lines, /old second/);
  } finally {
    window.dispose();
  }
});

test("scroll bounds reflect rendered line counts instead of capped estimates", () => {
  const content = Array.from({ length: 120 }, (_, index) => `wrapped row ${index}`).join("\n");
  const { agents } = fixture([content]);
  const tui = { terminal: { rows: 30 }, requestRender() {} } as unknown as TUI;
  const window = new SubagentsWindow(agents, tui, theme, keysFor({}), () => {}, true);
  try {
    window.render(100);
    const scroll = Reflect.get(window, "scroll") as number;
    assert.ok(scroll > 40, `expected rendered scroll maximum, got ${scroll}`);
    assert.match(window.render(100).join("\n"), /wrapped row 119/);
  } finally {
    window.dispose();
  }
});
