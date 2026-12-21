import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractiveMode, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { copyableMessages, installCopyCommand, openCopyMenu } from "./copy.ts";

type StoredMessage = Record<string, unknown>;

function context(branch: StoredMessage[], options: {
  select?: (title: string, choices: string[]) => Promise<string | undefined>;
  notify?: (message: string, type?: string) => void;
} = {}): ExtensionContext {
  const notifications: { message: string; type: string | undefined }[] = [];
  const ctx = {
    mode: "tui",
    sessionManager: { getBranch: () => branch },
    ui: {
      select: options.select ?? (async () => undefined),
      notify: options.notify ?? ((message: string, type?: string) => { notifications.push({ message, type }); }),
    },
  } as unknown as ExtensionContext;
  return Object.assign(ctx, { notifications });
}

function message(role: string, content: unknown): StoredMessage {
  return { type: "message", message: { role, content } };
}

test("copyable messages collect user prompts and assistant text, skipping tools and empty content", () => {
  const messages = copyableMessages([
    message("user", "first prompt"),
    message("assistant", [
      { type: "thinking", thinking: "private" },
      { type: "text", text: "answer part" },
      { type: "toolCall", id: "call", name: "bash", arguments: {} },
      { type: "text", text: "more" },
    ]),
    message("toolResult", [{ type: "text", text: "output" }]),
    message("assistant", ""),
    { type: "custom", customType: "x", data: {} },
    message("user", [{ type: "text", text: "second" }, { type: "image", data: "", mimeType: "image/png" }]),
  ]);
  assert.deepEqual(messages, [
    { role: "user", text: "first prompt" },
    { role: "assistant", text: "answer part\nmore" },
    { role: "user", text: "second" },
  ]);
});

test("/copy menu lists messages newest first and copies the selected text", async () => {
  const branch = [
    message("user", "first prompt\nwith detail"),
    message("assistant", "first answer"),
    message("user", "second prompt"),
  ];
  let menu: { title: string; choices: string[] } | undefined;
  const ctx = context(branch, {
    select: async (title, choices) => {
      menu = { title, choices };
      return choices[1];
    },
  });
  const copied: string[] = [];
  await openCopyMenu(ctx, async (text) => { copied.push(text); });
  assert.ok(menu);
  assert.equal(menu.title, "copy message");
  assert.deepEqual(menu.choices, [
    "3. user: second prompt",
    "2. assistant: first answer",
    "1. user: first prompt with detail",
  ]);
  assert.deepEqual(copied, ["first answer"]);
  assert.deepEqual((ctx as unknown as { notifications: unknown[] }).notifications, [
    { message: "copied assistant message", type: "info" },
  ]);
});

test("/copy menu handles empty sessions, cancellation, and clipboard errors", async () => {
  const warnings: string[] = [];
  const empty = context([], { notify: (text) => { warnings.push(text); } });
  await openCopyMenu(empty, async () => {});
  assert.deepEqual(warnings, ["no messages to copy"]);

  const messages = [message("user", "keep me")];
  const cancelCtx = context(messages);
  let copies = 0;
  await openCopyMenu(cancelCtx, async () => { copies++; });
  assert.equal(copies, 0);

  const failures: string[] = [];
  const failureCtx = context(messages, {
    select: async (_title, choices) => choices[0],
    notify: (text, type) => { if (type === "error") failures.push(text); },
  });
  await openCopyMenu(failureCtx, async () => { throw new Error("clipboard unavailable"); });
  assert.deepEqual(failures, ["copy failed: clipboard unavailable"]);
});

test("installed /copy keeps the hotkey selection path on the native handler and restores on dispose", async () => {
  const key = "handleCopyCommand";
  const original = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, key);
  assert.ok(original);
  const calls: (Record<string, unknown> | undefined)[] = [];
  const native = async function (options?: Record<string, unknown>) { calls.push(options); };
  Object.defineProperty(InteractiveMode.prototype, key, { ...original, value: native });
  try {
    const branch = [message("user", "copy me")];
    const selections: string[][] = [];
    const ctx = context(branch, {
      select: async (_title, choices) => { selections.push(choices); return undefined; },
    });
    const dispose = installCopyCommand(ctx);
    try {
      const patched = (InteractiveMode.prototype as unknown as Record<string, unknown>)[key] as
        (this: unknown, options?: Record<string, unknown>) => Promise<void>;
      assert.notEqual(patched, native);
      await patched.call({}, undefined);
      assert.deepEqual(selections, [["1. user: copy me"]]);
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
