import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssistantMessageComponent, BashExecutionComponent, BranchSummaryMessageComponent, CustomMessageComponent,
  createBashToolDefinition, initTheme, ToolExecutionComponent,
  type MessageRenderer, type SessionEntry, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, Text, type TUI } from "@earendil-works/pi-tui";
import { branchMessages, sessionTranscriptContext, TranscriptRenderer, type TranscriptMessage } from "./transcript.ts";
import { installUserPrompts } from "../piutify/user.ts";

initTheme("dark", false);

const tui = { terminal: { rows: 20, columns: 100 }, requestRender() {} } as unknown as TUI;
type ToolDefinitionArg = ConstructorParameters<typeof ToolExecutionComponent>[4];

function renderText(container: Container): string {
  return stripTerminalSequences(container.render(100).join("\n"));
}

test("branchMessages uses pi session conversion and filters hidden custom and summary entries", () => {
  const timestamp = "2024-01-01T00:00:00.000Z";
  const bash = {
    role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0,
    cancelled: false, truncated: false, timestamp: 1,
  };
  const entries: unknown[] = [
    { type: "message", id: "u", parentId: null, timestamp, message: { role: "user", content: null, timestamp: 1 } },
    { type: "message", id: "a", parentId: "u", timestamp, message: { role: "assistant", content: null, timestamp: 1 } },
    { type: "message", id: "s", parentId: "a", timestamp, message: { role: "system", timestamp: 1 } },
    { type: "message", id: "b", parentId: "s", timestamp, message: bash },
    { type: "custom_message", id: "c1", parentId: "b", timestamp, customType: "notice", content: "shown", display: true },
    { type: "custom_message", id: "c2", parentId: "c1", timestamp, customType: "secret", content: "hidden", display: false },
    { type: "branch_summary", id: "bs", parentId: "c2", timestamp, fromId: "u", summary: "branch sum" },
    {
      type: "compaction", id: "cp", parentId: "bs", timestamp, summary: "compact sum", firstKeptEntryId: "u",
      tokensBefore: 12, systemMessage: { role: "system", content: "compaction snapshot", timestamp: 1 },
    },
    { type: "custom", id: "state", parentId: "cp", timestamp, customType: "state", data: {} },
    { type: "message", id: "bad", parentId: "state", timestamp, message: null },
    { type: "message", id: "unknown", parentId: "bad", timestamp, message: { role: "mystery", content: "nope", timestamp: 1 } },
    null,
  ];
  const messages = branchMessages(entries);
  assert.deepEqual(messages.map((message) => message.role), [
    "user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary",
  ]);
  const [userMessage, assistantMessage] = messages;
  if (userMessage?.role !== "user" || assistantMessage?.role !== "assistant") {
    throw new Error("expected user and assistant messages");
  }
  assert.deepEqual(userMessage.content, []);
  assert.deepEqual(assistantMessage.content, []);
  assert.deepEqual(messages[2], bash);
  const custom = messages[3];
  assert.equal(custom?.role, "custom");
  assert.equal(custom.customType, "notice");
  assert.equal(custom.content, "shown");
  assert.equal(custom.display, true);
  const branch = messages[4];
  assert.equal(branch?.role, "branchSummary");
  assert.equal(branch.summary, "branch sum");
  assert.equal(branch.fromId, "u");
  assert.equal(branch.timestamp, Date.parse(timestamp));
  const compaction = messages[5];
  assert.equal(compaction?.role, "compactionSummary");
  assert.equal(compaction.summary, "compact sum");
  assert.equal(compaction.tokensBefore, 12);
  assert.equal(compaction.timestamp, Date.parse(timestamp));

  const filtered = branchMessages(entries, { summaries: false });
  assert.deepEqual(filtered.map((message) => message.role), [
    "user", "assistant", "bashExecution", "custom",
  ]);
});

test("renderer renders branch summaries, displayed custom messages, and bash output", () => {
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const container = new Container();
  const messages = [
    { role: "branchSummary", summary: "returned", fromId: "a", timestamp: 1 },
    { role: "custom", customType: "notice", content: "hello custom", display: true, timestamp: 2 },
    { role: "custom", customType: "hidden", content: "secret", display: false, timestamp: 3 },
    {
      role: "bashExecution", command: "echo hi", output: "hi there", exitCode: 0,
      cancelled: false, truncated: false, timestamp: 4,
    },
  ] as unknown as TranscriptMessage[];
  renderer.render(container, messages, { cwd: "/work" });
  assert.ok(container.children[0] instanceof BranchSummaryMessageComponent);
  assert.ok(container.children[1] instanceof CustomMessageComponent);
  assert.ok(container.children[2] instanceof BashExecutionComponent);
  const text = renderText(container);
  assert.match(text, /\[branch\]/);
  assert.match(text, /\[notice\]/);
  assert.match(text, /hello custom/);
  assert.doesNotMatch(text, /secret/);
  assert.match(text, /echo hi/);
  assert.match(text, /hi there/);
});

test("renderer normalizes null content and contains malformed content", () => {
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const container = new Container();
  const assistantWithNull = { role: "assistant", content: null, stopReason: "error", errorMessage: "boom", timestamp: 1 };
  const call = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }],
    timestamp: 2,
  };
  const resultWithNull = { role: "toolResult", toolCallId: "call-1", content: null, isError: false, timestamp: 3 };
  renderer.render(container, [assistantWithNull, call, resultWithNull] as unknown as TranscriptMessage[], { cwd: "/work" });
  assert.ok(container.children.some((child) => child instanceof AssistantMessageComponent));
  const text = renderText(container);
  assert.match(text, /boom/);
  assert.match(text, /\$ ls/);
  assert.doesNotThrow(() => { container.render(100); });

  const malformed = new TranscriptRenderer({ tui, hideThinking: true });
  const malformedContainer = new Container();
  malformed.render(malformedContainer, [
    { role: "assistant", content: "broken", timestamp: 1 },
    call,
    { role: "toolResult", toolCallId: "call-1", content: "oops", isError: false, timestamp: 3 },
    { role: "toolResult", toolCallId: "call-1", content: [null, { type: "text", text: "valid" }], isError: false, timestamp: 4 },
  ] as unknown as TranscriptMessage[], { cwd: "/work" });
  assert.match(renderText(malformedContainer), /valid/);
  assert.doesNotThrow(() => { malformedContainer.render(100); });
});

test("renderer refreshes user content and rebuilds tools when resolution or cwd changes", () => {
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const container = new Container();
  const user = (content: string) => ({ role: "user", content, timestamp: 1 }) as unknown as TranscriptMessage;
  renderer.render(container, [user("first")], { cwd: "/work" });
  assert.match(renderText(container), /first/);
  container.clear();
  renderer.render(container, [user("second")], { cwd: "/work" });
  const updated = renderText(container);
  assert.match(updated, /second/);
  assert.doesNotMatch(updated, /first/);

  const call = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo ok" } }],
    timestamp: 2,
  } as unknown as TranscriptMessage;
  const tool = (marker: string): NonNullable<ToolDefinitionArg> => ({
    renderCall: (_args: unknown, _theme: unknown, context: { cwd: string }) => new Text(`${marker}@${context.cwd}`, 0, 0),
  });
  const toolFor = (container: Container) =>
    container.children.find((child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent);

  container.clear();
  renderer.render(container, [call], { cwd: "/one" });
  assert.match(renderText(container), /\$ echo ok/);
  const fallback = toolFor(container);

  container.clear();
  renderer.render(container, [call], { cwd: "/one", resolveTool: () => tool("resolved") });
  assert.match(renderText(container), /resolved@\/one/);
  const resolved = toolFor(container);
  assert.notEqual(resolved, fallback);

  container.clear();
  renderer.render(container, [call], { cwd: "/two", resolveTool: () => tool("resolved") });
  assert.match(renderText(container), /resolved@\/two/);
  const moved = toolFor(container);
  assert.notEqual(moved, resolved);

  const other = tool("other");
  container.clear();
  renderer.render(container, [call], { cwd: "/two", resolveTool: () => other });
  assert.match(renderText(container), /other@\/two/);
  const replaced = toolFor(container);
  assert.notEqual(replaced, moved);

  container.clear();
  renderer.render(container, [call], { cwd: "/two", resolveTool: () => other });
  assert.equal(toolFor(container), replaced);
});

test("renderer uses built-in tool renderers and the shared session presentation pipeline", () => {
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const builtIns = new Container();
  const bashCall = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-builtin", name: "bash", arguments: { command: "echo hi" } }],
    stopReason: "stop",
    timestamp: 1,
  } as unknown as TranscriptMessage;
  renderer.render(builtIns, [bashCall], { cwd: "/work" });
  const builtInText = renderText(builtIns);
  assert.match(builtInText, /\$ echo hi/);
  assert.doesNotMatch(builtInText, /"command"/);

  let resolverCalls = 0;
  const makeRunner = () => ({
    resolveToolRenderers(name: string, base: () => ToolRenderers | undefined): ToolRenderers | undefined {
      resolverCalls++;
      return {
        ...(base() ?? {}),
        renderCall: () => new Text(`EXT:${name}`, 0, 0),
        renderResult: () => new Text("EXT-RESULT", 0, 0),
      };
    },
    getMessageRenderer(customType: string): MessageRenderer | undefined {
      return customType === "notice" ? () => new Text("CUSTOM-EXT", 0, 0) : undefined;
    },
  });
  const definition = createBashToolDefinition("/work");
  let runner = makeRunner();
  const session = {
    get extensionRunner() { return runner; },
    getToolDefinition(name: string) { return name === "bash" ? definition : undefined; },
  };
  const presentation = sessionTranscriptContext(session);
  assert.equal(presentation.resolveTool, sessionTranscriptContext(session).resolveTool);
  const messages = [
    bashCall,
    { role: "custom", customType: "notice", content: "hello", display: true, timestamp: 2 },
  ] as unknown as TranscriptMessage[];
  const container = new Container();
  renderer.render(container, messages, { cwd: "/work", ...presentation });
  assert.match(renderText(container), /EXT:bash/);
  assert.match(renderText(container), /CUSTOM-EXT/);
  assert.equal(resolverCalls, 1);
  const firstTool = container.children.find((child) => child instanceof ToolExecutionComponent);
  assert.ok(firstTool);
  container.clear();
  renderer.render(container, messages, { cwd: "/work", ...presentation });
  assert.equal(container.children.find((child) => child instanceof ToolExecutionComponent), firstTool);
  assert.equal(resolverCalls, 1, "stable session resolution reuses the tool component");
  container.clear();
  runner = makeRunner();
  renderer.render(container, messages, { cwd: "/work", ...presentation });
  assert.equal(resolverCalls, 2, "a new extension runner invalidates the resolution cache");
  assert.notEqual(container.children.find((child) => child instanceof ToolExecutionComponent), firstTool);
});

test("renderer sanitizes terminal controls across every transcript role", () => {
  const payload = "\x1b]52;c;ZXZpbA==\x07\x1b[2J\u009b31m\u202e\u2028";
  const renderer = new TranscriptRenderer({ tui, hideThinking: false });
  const container = new Container();
  const bash = createBashToolDefinition("/work");
  const messages = [
    { role: "user", content: `user ${payload}`, timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "text", text: `assistant ${payload}` },
        { type: "thinking", thinking: `thinking ${payload}` },
        { type: "toolCall", id: "call-1", name: "bash", arguments: { command: `echo ${payload}`, nested: { value: payload } } },
        { type: "toolCall", id: "call-2", name: "probe", arguments: { nested: [payload] } },
      ],
      stopReason: "stop",
      timestamp: 2,
    },
    { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: `result ${payload}` }], isError: false, timestamp: 3 },
    {
      role: "toolResult", toolCallId: "call-2", content: [{ type: "text", text: `details ${payload}` }],
      details: { nested: [payload] }, isError: false, timestamp: 4,
    },
    { role: "custom", customType: `notice${payload}`, content: `custom ${payload}`, display: true, timestamp: 5 },
    { role: "branchSummary", summary: `branch ${payload}`, fromId: "u", timestamp: 6 },
    { role: "compactionSummary", summary: `compact ${payload}`, tokensBefore: 1, timestamp: 7 },
    {
      role: "bashExecution", command: `echo ${payload}`, output: `out ${payload}`, exitCode: 0,
      cancelled: false, truncated: true, fullOutputPath: `/tmp/${payload}`,
      fullOutputError: `err ${payload}`, timestamp: 8,
    },
  ] as unknown as TranscriptMessage[];
  renderer.render(container, messages, {
    cwd: "/work",
    resolveTool: (name) => name === "probe"
      ? {
        renderCall: (args) => new Text(`PROBE ${JSON.stringify(args)}`, 0, 0),
        renderResult: (result) => new Text(`DETAILS ${JSON.stringify(result.details)}`, 0, 0),
      }
      : name === "bash" ? bash : undefined,
  });
  const raw = container.render(100).join("\n");
  for (const forbidden of ["\x1b]52;", "\x1b[2J", "\u009b", "\u202e", "\u2028"]) {
    assert.ok(!raw.includes(forbidden), `leaked ${JSON.stringify(forbidden)}`);
  }
  const text = stripTerminalSequences(raw);
  for (const expected of ["assistant", "thinking", "result", "PROBE", "DETAILS", "custom", "branch", "compact", "echo"]) {
    assert.match(text, new RegExp(expected));
  }
});

test("renderer sanitizes object keys in tool arguments and result details", () => {
  const payload = "\x1b]52;c;ZXZpbA==\x07\x1b[2J\u061c\u200e\u200f\u202e";
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const container = new Container();
  let seenArgs: Record<string, unknown> | undefined;
  let seenDetails: Record<string, unknown> | undefined;
  const call = {
    role: "assistant",
    content: [{
      type: "toolCall", id: "call-keys", name: "probe",
      arguments: {
        [`arg${payload}`]: `value${payload}`,
        safe: "kept",
        nested: {
          [`deep${payload}`]: "deep",
          colliding: "first",
          [`colliding${payload}`]: "second",
        },
      },
    }],
    stopReason: "stop",
    timestamp: 1,
  } as unknown as TranscriptMessage;
  const result = {
    role: "toolResult", toolCallId: "call-keys",
    content: [{ type: "text", text: "done" }],
    details: {
      detail: "first",
      [`detail${payload}`]: "second",
      safe: "kept",
    },
    isError: false, timestamp: 2,
  } as unknown as TranscriptMessage;
  renderer.render(container, [call, result], {
    cwd: "/work",
    resolveTool: (name) => name === "probe"
      ? {
        renderCall: (args) => { seenArgs = args as Record<string, unknown>; return new Text(`ARGS ${JSON.stringify(args)}`, 0, 0); },
        renderResult: (value) => { seenDetails = value.details as Record<string, unknown>; return new Text(`DETAILS ${JSON.stringify(value.details)}`, 0, 0); },
      }
      : undefined,
  });
  const raw = container.render(100).join("\n");
  for (const forbidden of ["\x1b]52;", "\x1b[2J", "\u061c", "\u200e", "\u200f", "\u202e"]) {
    assert.ok(!raw.includes(forbidden), `leaked ${JSON.stringify(forbidden)}`);
  }
  assert.ok(seenArgs);
  assert.deepEqual(Object.keys(seenArgs), ["arg", "safe", "nested"]);
  assert.equal(seenArgs.arg, "value");
  const nested = seenArgs.nested as Record<string, unknown>;
  assert.deepEqual(Object.keys(nested), ["deep", "colliding"]);
  assert.equal(nested.deep, "deep");
  assert.equal(nested.colliding, "second");
  assert.ok(seenDetails);
  assert.deepEqual(Object.keys(seenDetails), ["detail", "safe"]);
  assert.equal(seenDetails.detail, "second");
  assert.equal(seenDetails.safe, "kept");
});

test("renderer completes pending tool calls for aborted and errored assistant turns", () => {
  const renderer = new TranscriptRenderer({ tui, hideThinking: true });
  const container = new Container();
  const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: { command: `run-${id}` } });
  const assistantError = {
    role: "assistant", content: [{ type: "text", text: "partial answer" }, call("call-1")],
    stopReason: "error", errorMessage: "provider failed", timestamp: 1,
  } as unknown as TranscriptMessage;
  renderer.render(container, [assistantError], { cwd: "/work" });
  let text = renderText(container);
  assert.match(text, /partial answer/);
  assert.match(text, /provider failed/);
  container.clear();
  renderer.render(container, [assistantError], { cwd: "/work" });
  assert.match(renderText(container), /provider failed/);

  const realResult = {
    role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "real completion" }],
    isError: false, timestamp: 2,
  } as unknown as TranscriptMessage;
  container.clear();
  renderer.render(container, [assistantError, realResult], { cwd: "/work" });
  text = renderText(container);
  assert.match(text, /real completion/);
  assert.doesNotMatch(text, /provider failed/);

  const aborted = {
    role: "assistant", content: [call("call-2"), call("call-3")],
    stopReason: "aborted", errorMessage: "Request was aborted", timestamp: 3,
  } as unknown as TranscriptMessage;
  const abortedRenderer = new TranscriptRenderer({ tui, hideThinking: true });
  const abortedContainer = new Container();
  abortedRenderer.render(abortedContainer, [aborted], { cwd: "/work" });
  const abortedText = renderText(abortedContainer);
  assert.equal((abortedText.match(/Operation aborted/g) ?? []).length, 2);
});

test("renderer scopes user prompt ordinals per transcript instead of the active branch", () => {
  const parentBranch = [1, 2, 3].map((index) => ({
    type: "message", id: `parent-${index}`, parentId: null, timestamp: "2024-01-01T00:00:00.000Z",
    message: { role: "user", content: `parent ${index}`, timestamp: index },
  })) as unknown as SessionEntry[];
  const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const restore = installUserPrompts(() => plainTheme, () => parentBranch);
  try {
    const renderer = new TranscriptRenderer({ tui, hideThinking: true });
    const container = new Container();
    const messages = [
      { role: "user", content: "child one", timestamp: 1 },
      { role: "user", content: "\x1b[2J  ", timestamp: 2 },
      { role: "user", content: "child two", timestamp: 3 },
    ] as unknown as TranscriptMessage[];
    renderer.render(container, messages, { cwd: "/work" });
    let text = renderText(container);
    assert.match(text, /1> child one/);
    assert.match(text, /2> child two/);
    assert.doesNotMatch(text, /4>/);
    container.clear();
    renderer.render(container, messages, { cwd: "/work", userPromptOrdinal: 5 });
    text = renderText(container);
    assert.match(text, /5> child one/);
    assert.match(text, /6> child two/);
  } finally {
    restore();
  }
});
