import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, SessionManager, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, TuiAltScreen, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { MockTerminal } from "../tests/mock-terminal.ts";
import { SubagentsWindow } from "./window.ts";
import type { Child, Subagents } from "./subagents.ts";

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

function fixture(messages: string[]) {
  const manager = SessionManager.inMemory("/work");
  for (const text of messages) manager.appendMessage({ role: "user", content: text, timestamp: 1 });
  const child = {
    id: "a", persona: { name: "worker" }, status: "done", revision: 1,
    manager, streaming: undefined, error: undefined, run: undefined,
  } as unknown as Child;
  const agents = {
    list: () => [child], subscribe: () => () => {}, resume: async () => ({}), interrupt: async () => {},
  } as unknown as Subagents;
  return { agents, child };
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
