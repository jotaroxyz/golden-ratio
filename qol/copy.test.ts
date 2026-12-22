import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initTheme, InteractiveMode,
  type ExtensionContext, type Theme,
} from "@earendil-works/pi-coding-agent";
import { setKeybindings, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { copyableBranch, copyableMessages, installCopyCommand, openCopyMenu } from "./copy.ts";

initTheme("dark", false);
const keybindings = KeybindingsManager.create();
setKeybindings(keybindings);

function entry(id: string, parentId: string | null, role: string, content: unknown) {
  return { type: "message", id, parentId, timestamp: 0, message: { role, content } };
}

const user = (id: string, parentId: string | null, content: string) => entry(id, parentId, "user", content);

interface HarnessOptions {
  copy?: (text: string) => Promise<void>;
  keys?: KeybindingsManager;
  afterInput?: (component: Component, input: string) => void;
}

function menuHarness(entries: unknown[], inputs: string[], options: HarnessOptions = {}) {
  const notifications: { message: string; type: string | undefined }[] = [];
  const copied: string[] = [];
  let rendered: string[] = [];
  let customCalls = 0;
  const activeKeys = options.keys ?? keybindings;
  const ctx = {
    mode: "tui",
    sessionManager: {
      getBranch: () => entries,
      getTree: () => { throw new Error("copy menu must not read the full session tree"); },
    },
    ui: {
      notify: (message: string, type?: string) => { notifications.push({ message, type }); },
      custom: async (factory: (tui: TUI, theme: Theme, keys: typeof keybindings, done: (value?: void) => void) => Component) => {
        customCalls++;
        const tui = { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI;
        const theme = {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
          italic: (text: string) => text,
        } as unknown as Theme;
        return new Promise<void>((resolve) => {
          const component = factory(tui, theme, activeKeys, () => resolve());
          rendered = component.render(100).map(stripTerminalSequences);
          for (const input of inputs) {
            component.handleInput?.(input);
            options.afterInput?.(component, input);
          }
        });
      },
    },
  } as unknown as ExtensionContext;
  const copy = options.copy ?? (async (text: string) => { copied.push(text); });
  return { ctx, notifications, copied, copy, rendered: () => rendered, customCalls: () => customCalls, activeKeys };
}

test("copyable messages collect user prompts and assistant text, skipping tools and empty content", () => {
  const messages = copyableMessages([
    entry("u1", null, "user", "first prompt"),
    entry("a1", "u1", "assistant", [
      { type: "thinking", thinking: "private" },
      { type: "text", text: "answer part" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
      { type: "text", text: "more" },
    ]),
    entry("t1", "a1", "toolResult", [{ type: "text", text: "output" }]),
    entry("a2", "t1", "assistant", ""),
    { type: "custom", id: "c1", parentId: "a2" },
    entry("u2", "c1", "user", [{ type: "text", text: "second" }, { type: "image", data: "", mimeType: "image/png" }]),
  ]);
  assert.deepEqual(messages, [
    { role: "user", text: "first prompt" },
    { role: "assistant", text: "answer part\nmore" },
    { role: "user", text: "second" },
  ]);
});

test("copyable branch is a flat chain of the current session's user and assistant messages", () => {
  const entries = [
    user("u1", null, "first prompt"),
    entry("a1", "u1", "assistant", [
      { type: "text", text: "first answer" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
    ]),
    entry("t1", "a1", "toolResult", "tool output"),
    { type: "custom", id: "c1", parentId: "t1" },
    entry("a2", "c1", "assistant", ""),
    user("u2", "a2", "second prompt"),
  ];
  const { tree, messages } = copyableBranch(entries);
  assert.deepEqual([...messages.keys()], ["u1", "a1", "u2"]);
  assert.deepEqual(messages.get("u2"), { role: "user", text: "second prompt" });
  assert.equal(tree.length, 1);
  assert.equal(tree[0]!.entry.id, "u1");
  assert.equal(tree[0]!.entry.parentId, null);
  const keptAssistant = tree[0]!.children[0]!;
  assert.equal(keptAssistant.entry.id, "a1");
  assert.equal(keptAssistant.entry.parentId, "u1");
  assert.equal(keptAssistant.children.length, 1);
  const keptSecond = keptAssistant.children[0]!;
  assert.equal(keptSecond.entry.id, "u2");
  assert.equal(keptSecond.entry.parentId, "a1");
  assert.deepEqual(keptSecond.children, []);
});

test("/copy opens the session-style picker without tree chrome, shows current messages, and copies the selection", async () => {
  const entries = [
    user("u1", null, "first prompt\nwith detail"),
    entry("a1", "u1", "assistant", [
      { type: "text", text: "first answer" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
    ]),
    entry("t1", "a1", "toolResult", "secret tool output"),
    user("u2", "t1", "second prompt"),
  ];
  const harness = menuHarness(entries, ["\x1b[A", "\r"]);
  await openCopyMenu(harness.ctx, harness.copy);
  assert.deepEqual(harness.copied, ["first answer"]);
  assert.deepEqual(harness.notifications, [{ message: "copied assistant message", type: "info" }]);
  const lines = harness.rendered();
  assert.ok(lines.some((line) => line.includes("Copy Message")), "uses the copy menu title");
  assert.ok(!lines.some((line) => line.includes("Session Tree")), "does not claim to be the session tree");
  const messageLines = lines.filter((line) => /(user|assistant): /.test(line));
  assert.ok(messageLines.some((line) => line.trim() === "› user: second prompt"));
  assert.ok(messageLines.some((line) => line.trim() === "user: first prompt with detail"));
  assert.ok(messageLines.some((line) => line.trim() === "assistant: first answer"));
  assert.ok(messageLines.every((line) => !/[•├└│]/.test(line)), "has no tree markers or connectors");
  assert.ok(!lines.join("\n").includes("secret tool output"));
});

test("/copy handles empty sessions, cancellation, clipboard errors, and the copy key", async () => {
  const warnings: string[] = [];
  const empty = menuHarness([], []);
  empty.ctx.ui.notify = (message: string) => { warnings.push(message); };
  await openCopyMenu(empty.ctx, empty.copy);
  assert.deepEqual(warnings, ["no messages to copy"]);
  assert.equal(empty.customCalls(), 0);

  const entries = [user("u1", null, "keep me")];
  const cancelled = menuHarness(entries, ["\x1b"]);
  await openCopyMenu(cancelled.ctx, cancelled.copy);
  assert.deepEqual(cancelled.copied, []);
  assert.deepEqual(cancelled.notifications, []);

  const failed = menuHarness(entries, ["\r"], {
    copy: async () => { throw new Error("clipboard unavailable"); },
  });
  await openCopyMenu(failed.ctx, failed.copy);
  assert.deepEqual(failed.notifications, [{ message: "copy failed: clipboard unavailable", type: "error" }]);

  const copiedKey = menuHarness(entries, ["\x18"]);
  await openCopyMenu(copiedKey.ctx, copiedKey.copy);
  assert.deepEqual(copiedKey.copied, ["keep me"]);
  assert.deepEqual(copiedKey.notifications, [{ message: "copied user message", type: "info" }]);
});

test("installed /copy keeps the hotkey selection path on the native handler and restores on dispose", async () => {
  const key = "handleCopyCommand";
  const original = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, key);
  assert.ok(original);
  const calls: (Record<string, unknown> | undefined)[] = [];
  const native = async function (options?: Record<string, unknown>) { calls.push(options); };
  Object.defineProperty(InteractiveMode.prototype, key, { ...original, value: native });
  try {
    const harness = menuHarness([user("u1", null, "copy me")], ["\x1b"]);
    const dispose = installCopyCommand(harness.ctx);
    try {
      const patched = (InteractiveMode.prototype as unknown as Record<string, unknown>)[key] as
        (this: unknown, options?: Record<string, unknown>) => Promise<void>;
      assert.notEqual(patched, native);
      await patched.call({}, undefined);
      assert.equal(harness.customCalls(), 1);
      assert.ok(harness.rendered().some((line) => line.includes("Copy Message")));
      assert.deepEqual(calls, []);
      await patched.call({}, { flashConfirmation: true, preferSelection: true });
      assert.deepEqual(calls, [{ flashConfirmation: true, preferSelection: true }]);
    } finally {
      dispose();
    }
    assert.equal(Object.getOwnPropertyDescriptor(InteractiveMode.prototype, key)?.value, native);
  } finally {
    Object.defineProperty(InteractiveMode.prototype, key, original);
  }
});

test("bare shifted-letter keys search messages instead of being swallowed as tree actions", async () => {
  const entries = [user("u1", null, "Lima alpha"), user("u2", "u1", "Tango beta")];
  for (const [key, query] of [["L", "L"], ["T", "T"]] as const) {
    const snapshots: string[][] = [];
    const harness = menuHarness(entries, [key, "\x1b", "\x1b"], {
      afterInput: (component) => { snapshots.push(component.render(100).map(stripTerminalSequences)); },
    });
    await openCopyMenu(harness.ctx, harness.copy);
    const searchLines = snapshots[0]!;
    assert.ok(searchLines.some((line) => line.includes(`Type to search: ${query}`)), `${key} starts a search query`);
    assert.ok(searchLines.some((line) => line.includes("(1/1)")), `${key} filters the message list`);
    assert.deepEqual(harness.copied, []);
  }
});

test("core navigation and confirm win over rebound hidden tree actions", async () => {
  const custom = new KeybindingsManager({
    "app.tree.editLabel": "up",
    "app.tree.toggleLabelTimestamp": "enter",
  } as never);
  setKeybindings(custom);
  try {
    const entries = [
      user("u1", null, "first prompt"),
      entry("a1", "u1", "assistant", [{ type: "text", text: "first answer" }]),
      user("u2", "a1", "second prompt"),
    ];
    const harness = menuHarness(entries, ["\x1b[A", "\r"], { keys: custom });
    await openCopyMenu(harness.ctx, harness.copy);
    assert.deepEqual(harness.copied, ["first answer"], "up moves and enter confirms even when tree actions claim those keys");
    assert.deepEqual(harness.notifications, [{ message: "copied assistant message", type: "info" }]);
  } finally {
    setKeybindings(keybindings);
  }
});
