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
  const result = (toolName: string, input: unknown, isError: boolean, text = "", toolCallId = "call") => emit("tool_result", {
    type: "tool_result",
    toolName,
    toolCallId,
    input,
    content: [{ type: "text", text }],
    isError,
  });
  const call = (toolName: string, input: unknown, toolCallId = "call") => emit("tool_call", {
    type: "tool_call",
    toolName,
    toolCallId,
    input,
  }) as { block?: boolean; reason?: string } | undefined;
  const start = (toolName: string, input: unknown, toolCallId: string) => emit("tool_execution_start", {
    type: "tool_execution_start", toolName, toolCallId, args: input,
  });
  const end = (toolName: string, isError: boolean, toolCallId: string) => emit("tool_execution_end", {
    type: "tool_execution_end", toolName, toolCallId, isError,
  });
  return { guard, state, emit, result, call, start, end };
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

test("parallel tool results are applied in model call order regardless of completion order", () => {
  const orders = [
    ["fast", "slow"],
    ["slow", "fast"],
  ] as const;
  for (const order of orders) {
    const f = fixture();
    // The second call is the one that failed; a preceding parallel success must not mask it.
    f.start("fast", "f", "c1");
    f.call("fast", "f", "c1");
    f.start("slow", "s", "c2");
    f.call("slow", "s", "c2");
    for (const name of order) {
      if (name === "fast") {
        f.result("fast", "f", false, "ok", "c1");
        f.end("fast", false, "c1");
      } else {
        f.result("slow", "s", true, "boom", "c2");
        f.end("slow", true, "c2");
      }
    }
    const retry = f.call("slow", "s", "c3");
    assert.ok(retry, `${order.join(" then ")} blocks the retry`);
    assert.equal(retry.block, true, `${order.join(" then ")} still records the last call's failure`);
    assert.match(retry.reason ?? "", /boom/);
  }

  for (const order of orders) {
    const f = fixture();
    // The second call succeeded; completion order cannot let the earlier failure win.
    f.start("slow", "s", "c1");
    f.call("slow", "s", "c1");
    f.start("fast", "f", "c2");
    f.call("fast", "f", "c2");
    for (const name of order) {
      if (name === "fast") {
        f.result("fast", "f", false, "ok", "c2");
        f.end("fast", false, "c2");
      } else {
        f.result("slow", "s", true, "boom", "c1");
        f.end("slow", true, "c1");
      }
    }
    assert.equal(f.call("slow", "s", "c3"), undefined, `${order.join(" then ")} clears via the last call's success`);
  }
});

test("immediate prepared calls preserve failure state when tool_execution_end has no tool_result", () => {
  const f = fixture();
  f.start("bash", { command: "ls missing" }, "c1");
  f.call("bash", { command: "ls missing" }, "c1");
  // A prepared call settles on its tool_result; the following end is a no-op.
  f.result("bash", { command: "ls missing" }, true, "missing", "c1");
  f.end("bash", true, "c1");
  assert.equal(f.call("bash", { command: "ls missing" }, "c2")?.block, true);

  // A blocked call never emits tool_result; its start/call/end must leave that failure intact.
  f.start("bash", { command: "ls missing" }, "c3");
  const blocked = f.call("bash", { command: "ls missing" }, "c3");
  assert.equal(blocked?.block, true);
  f.end("bash", true, "c3");
  assert.equal(f.call("bash", { command: "ls missing" }, "c4")?.block, true);
});
