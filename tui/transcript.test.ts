import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssistantMessageComponent, BashExecutionComponent, BranchSummaryMessageComponent, CustomMessageComponent,
  initTheme, ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, Text, type TUI } from "@earendil-works/pi-tui";
import { branchMessages, TranscriptRenderer, type TranscriptMessage } from "./transcript.ts";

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
    { type: "compaction", id: "cp", parentId: "bs", timestamp, summary: "compact sum", firstKeptEntryId: "u", tokensBefore: 12 },
    { type: "custom", id: "state", parentId: "cp", timestamp, customType: "state", data: {} },
    { type: "message", id: "bad", parentId: "state", timestamp, message: null },
    null,
  ];
  const messages = branchMessages(entries);
  assert.deepEqual(messages.map((message) => message.role), [
    "user", "assistant", "system", "bashExecution", "custom", "branchSummary", "compactionSummary",
  ]);
  const [userMessage, assistantMessage, systemMessage] = messages;
  if (userMessage?.role !== "user" || assistantMessage?.role !== "assistant" || systemMessage?.role !== "system") {
    throw new Error("expected user, assistant, and system messages");
  }
  assert.deepEqual(userMessage.content, []);
  assert.deepEqual(assistantMessage.content, []);
  assert.equal(systemMessage.content, "");
  assert.deepEqual(messages[3], bash);
  const custom = messages[4];
  assert.equal(custom?.role, "custom");
  assert.equal(custom.customType, "notice");
  assert.equal(custom.content, "shown");
  assert.equal(custom.display, true);
  const branch = messages[5];
  assert.equal(branch?.role, "branchSummary");
  assert.equal(branch.summary, "branch sum");
  assert.equal(branch.fromId, "u");
  assert.equal(branch.timestamp, Date.parse(timestamp));
  const compaction = messages[6];
  assert.equal(compaction?.role, "compactionSummary");
  assert.equal(compaction.summary, "compact sum");
  assert.equal(compaction.tokensBefore, 12);
  assert.equal(compaction.timestamp, Date.parse(timestamp));

  const filtered = branchMessages(entries, { summaries: false });
  assert.deepEqual(filtered.map((message) => message.role), [
    "user", "assistant", "system", "bashExecution", "custom",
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
  assert.match(text, /bash/);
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
  assert.match(renderText(container), /bash/);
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
