/* eslint-disable no-control-regex -- terminal control assertions deliberately match control bytes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, SessionManager, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { installUserPrompts } from "../piutify/user.ts";
import { SubagentsWindow } from "./window.ts";
import type { Child, Subagents } from "./subagents.ts";

initTheme("dark", false);
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const keys = { matches: () => false } as unknown as KeybindingsManager;
const CONTROL_BYTES = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

function windowFor(child: Child, tui: TUI): SubagentsWindow {
  const agents = {
    list: () => [child],
    subscribe: () => () => {},
    resume: async () => ({}),
    interrupt: async () => {},
  } as unknown as Subagents;
  return new SubagentsWindow(agents, tui, theme, keys, () => {}, true);
}

test("subagent window sanitizes ids, persona names, and error text at render boundaries", () => {
  const payload = "\x1b]52;c;ZXZpbA==\x07\x1b[2J\u009b31m\u061c\u200e\u200f\u202e";
  const manager = SessionManager.inMemory("/work");
  const child = {
    id: `agent${payload}name`,
    persona: { name: `persona${payload}name` },
    status: "done",
    revision: 1,
    manager,
    streaming: undefined,
    error: `first line${payload}\nsecond line${payload}`,
    run: undefined,
  } as unknown as Child;
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const window = windowFor(child, tui);
  try {
    let raw = window.render(100).join("\n");
    assert.doesNotMatch(raw, CONTROL_BYTES);
    assert.ok(!raw.includes("\x1b"));
    assert.match(raw, /agentname/);
    assert.match(raw, /personaname/);
    assert.match(raw, /first line/);
    assert.match(raw, /second line/);

    Reflect.get(window, "reportError").call(window, new Error(`footer${payload}message`));
    raw = window.render(100).join("\n");
    assert.doesNotMatch(raw, CONTROL_BYTES);
    assert.ok(!raw.includes("\x1b"));
    assert.match(raw, /footermessage/);

    window.handleInput("r");
    raw = window.render(100).join("\n");
    assert.ok(!raw.includes("\x1b]52"));
    assert.doesNotMatch(stripTerminalSequences(raw), CONTROL_BYTES);
    assert.match(stripTerminalSequences(raw), /resume agentname/);
  } finally {
    window.dispose();
  }
});

test("subagent window keeps user prompt ordinals running across message groups", () => {
  const manager = SessionManager.inMemory("/work");
  manager.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
  manager.appendMessage({ role: "user", content: "second prompt", timestamp: 2 });
  const child = {
    id: "a",
    persona: { name: "worker" },
    status: "done",
    revision: 1,
    manager,
    streaming: undefined,
    error: undefined,
    run: undefined,
  } as unknown as Child;
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const restore = installUserPrompts(() => plainTheme, () => manager.getBranch());
  const window = windowFor(child, tui);
  try {
    const raw = stripTerminalSequences(window.render(100).join("\n"));
    assert.match(raw, /1> first prompt/);
    assert.match(raw, /2> second prompt/);
    assert.doesNotMatch(raw, /1> second prompt/);
  } finally {
    window.dispose();
    restore();
  }
});
