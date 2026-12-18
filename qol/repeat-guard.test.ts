import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRepeatGuard } from "./repeat-guard.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function fixture(initialEnabled = true) {
  const handlers = new Map<string, Handler[]>();
  const state = { enabled: initialEnabled };
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;
  const guard = registerRepeatGuard(pi, () => state.enabled);
  const emit = (event: string, payload: unknown) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) result = handler(payload, undefined) ?? result;
    return result;
  };
  const result = (toolName: string, input: unknown, isError: boolean, text = "") => emit("tool_result", {
    type: "tool_result",
    toolName,
    toolCallId: "call",
    input,
    content: [{ type: "text", text }],
    isError,
  });
  const call = (toolName: string, input: unknown) => emit("tool_call", {
    type: "tool_call",
    toolName,
    toolCallId: "call",
    input,
  }) as { block?: boolean; reason?: string } | undefined;
  return { guard, state, emit, result, call };
}

test("an identical failed tool call is blocked with the previous error", () => {
  const f = fixture();
  f.result("bash", { command: "ls missing", timeout: 300 }, true, "ls: cannot access 'missing': No such file or directory");
  const blocked = f.call("bash", { command: "ls missing", timeout: 300 });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason ?? "", /same bash call with identical arguments already failed/);
  assert.match(blocked.reason ?? "", /No such file or directory/);
  assert.match(blocked.reason ?? "", /Change the arguments or approach/);
  // key order does not change call identity
  assert.equal(f.call("bash", { timeout: 300, command: "ls missing" })?.block, true);
  // blocked calls do not clear the failure
  assert.equal(f.call("bash", { command: "ls missing", timeout: 300 })?.block, true);
});

test("different arguments, another tool result, or user input allow the retry", () => {
  const f = fixture();
  const input = { command: "false", timeout: 300 };
  f.result("bash", input, true, "exit 1");
  assert.equal(f.call("bash", { command: "true", timeout: 300 }), undefined);
  assert.equal(f.call("bash", input)?.block, true);

  f.result("read", { path: "a" }, true, "missing");
  assert.equal(f.call("bash", input), undefined, "another failed tool becomes the tracked failure");
  assert.equal(f.call("read", { path: "a" })?.block, true);

  f.result("read", { path: "b" }, false, "ok");
  assert.equal(f.call("read", { path: "a" }), undefined, "a successful tool result resets the guard");

  f.result("bash", input, true, "exit 1");
  assert.equal(f.call("bash", input)?.block, true);
  f.emit("input", { type: "input", text: "try something else", source: "interactive" });
  assert.equal(f.call("bash", input), undefined);
});

test("nested argument order does not change identity but array order does", () => {
  const f = fixture();
  f.result("edit", { path: "a", edits: [{ oldText: "x", newText: "y" }] }, true, "failed");
  assert.equal(f.call("edit", { edits: [{ newText: "y", oldText: "x" }], path: "a" })?.block, true);
  assert.equal(f.call("edit", { path: "a", edits: [{ oldText: "y", newText: "x" }] }), undefined);
});

test("the blocked reason keeps the previous error excerpt bounded", () => {
  const f = fixture();
  const huge = `${"x".repeat(10_000)}TAIL`;
  f.result("bash", { command: "noisy", timeout: 300 }, true, huge);
  const blocked = f.call("bash", { command: "noisy", timeout: 300 });
  assert.equal(blocked?.block, true);
  assert.ok((blocked.reason ?? "").length < 700, "huge output is not echoed back");
  assert.equal((blocked.reason ?? "").includes("TAIL"), false);
  assert.match(blocked.reason ?? "", /\.\.\./);
});

test("a disabled guard passes calls through and clears tracked failures", () => {
  const f = fixture(false);
  const input = { command: "false", timeout: 300 };
  f.result("bash", input, true, "exit 1");
  assert.equal(f.call("bash", input), undefined);
  f.state.enabled = true;
  assert.equal(f.call("bash", input), undefined, "failures seen while disabled are not tracked");
  f.result("bash", input, true, "exit 1");
  assert.equal(f.call("bash", input)?.block, true);
  f.state.enabled = false;
  assert.equal(f.call("bash", input), undefined);
  f.state.enabled = true;
  assert.equal(f.call("bash", input), undefined, "disabling clears the tracked failure");
});

test("empty errors still produce a useful reason and reset clears state", () => {
  const f = fixture();
  f.result("bash", { command: "x", timeout: 300 }, true, "");
  assert.match(f.call("bash", { command: "x", timeout: 300 })?.reason ?? "", /\(no error text\)/);
  f.guard.reset();
  assert.equal(f.call("bash", { command: "x", timeout: 300 }), undefined);
});
