import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager, UserMessageComponent, getMarkdownTheme, initTheme, type MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { validateThemeJson } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js";
import { loadThemeFromPath, setThemeInstance, setThemeJsonValidator } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { installUserPrompts, withUserPromptIterations } from "./user.ts";

setThemeJsonValidator(validateThemeJson);
initTheme("dark");
const dark = loadThemeFromPath(fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json", import.meta.url)));
const light = loadThemeFromPath(fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json", import.meta.url)));
const plain = (component: UserMessageComponent, width = 80) => component.render(width).map((line) => stripTerminalSequences(line).trimEnd());
const centered = (lines: string[], width = 80) => {
  const margin = Math.floor((width - Math.max(...lines.map(visibleWidth))) / 2);
  return lines.map((line) => " ".repeat(margin) + line);
};
const append = (session: SessionManager, content: string) => session.appendMessage({ role: "user", content, timestamp: Date.now() });

test("sent prompts center their numbered prefix and text without a message background", () => {
  setThemeInstance(dark);
  const session = SessionManager.inMemory();
  const restore = installUserPrompts(() => dark, () => session.getBranch());
  try {
    const component = new UserMessageComponent("hello **world** 界🙂e\u0301", getMarkdownTheme(), 5);
    assert.deepEqual(plain(component), centered(["1> hello world 界🙂e\u0301"]));
    const lines = component.render(80);
    assert.ok(lines[0]!.includes(dark.getFgAnsi("success")));
    assert.ok(!lines[0]!.includes(dark.getBgAnsi("userMessageBg")));
    for (const zone of ["A", "B", "C"]) assert.ok(lines[0]!.includes(`\x1b]133;${zone}\x07`));
    const saved = [...lines];
    for (const width of [0, 1, 2, 3, 4, 8, 20, 80, 160]) {
      for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width);
    }
    assert.deepEqual(lines, saved, "resizing does not mutate earlier frames");
    component.setOutputPad(8);
    assert.deepEqual(plain(component), centered(["1> hello world 界🙂e\u0301"]));
  } finally { restore(); }
});

test("continuations align under the prompt and native Markdown transformers retain metadata and width", () => {
  const session = SessionManager.inMemory();
  const id = append(session, "first  \nsecond");
  const contexts: MarkdownTransformContext[] = [];
  const restore = installUserPrompts(() => dark, () => session.getBranch());
  try {
    const component = new UserMessageComponent("first  \nsecond", getMarkdownTheme(), 4, [
      (text, context) => { contexts.push(context); return text.replace("second", "changed"); },
    ], id, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(plain(component), centered(["1> first", "   changed"]));
    const context = contexts[0];
    assert.ok(context);
    assert.equal(context.messageType, "user");
    assert.equal(context.messageId, id);
    assert.equal(context.timestamp, "2026-01-01T00:00:00.000Z");
    assert.equal(context.availableWidth, 77);
    const wrapped = new UserMessageComponent("word ".repeat(30), getMarkdownTheme(), 1, [], id);
    const rows = plain(wrapped, 20);
    assert.ok(rows.length > 1);
    assert.ok(rows[0]!.trimStart().startsWith("1> word"));
    const margin = rows[0]!.indexOf("1>");
    for (const row of rows.slice(1)) assert.ok(row.startsWith(" ".repeat(margin + 3) + "word"));
    const longest = Math.max(...rows.map(visibleWidth));
    assert.ok(Math.abs(margin - (20 - longest)) <= 1, "the wrapped block is centered as a unit");
  } finally { restore(); }
});

test("numbering survives live persistence, repeated prompts, restored history, compaction and branch changes, and resets per session", () => {
  let session = SessionManager.inMemory();
  const restore = installUserPrompts(() => dark, () => session.getBranch());
  try {
    const first = new UserMessageComponent("repeat");
    const firstId = append(session, "repeat");
    const second = new UserMessageComponent("repeat");
    const secondId = append(session, "repeat");
    assert.deepEqual(plain(first), centered(["1> repeat"]));
    assert.deepEqual(plain(second), centered(["2> repeat"]));
    first.setOutputPad(6);
    second.setOutputPad(6);
    assert.deepEqual(plain(first), centered(["1> repeat"]));
    assert.deepEqual(plain(second), centered(["2> repeat"]));
    for (const [index, id] of [firstId, secondId].entries()) {
      assert.deepEqual(plain(new UserMessageComponent("repeat", getMarkdownTheme(), 1, [], id)), centered([`${index + 1}> repeat`]));
    }
    session.appendCompaction("summary", secondId, 1000);
    assert.deepEqual(plain(new UserMessageComponent("repeat", getMarkdownTheme(), 1, [], secondId)), centered(["2> repeat"]));
    assert.deepEqual(plain(new UserMessageComponent("after compaction")), centered(["3> after compaction"]));
    session.branch(firstId);
    assert.deepEqual(plain(new UserMessageComponent("new branch")), centered(["2> new branch"]));
    session = SessionManager.inMemory();
    assert.deepEqual(plain(new UserMessageComponent("new session")), centered(["1> new session"]));
  } finally { restore(); }
});

test("theme invalidation refreshes cached prompts and uninstall restores native rendering", () => {
  let palette = dark;
  setThemeInstance(palette);
  const native = new UserMessageComponent("hello").render(80);
  const nativeSecond = new UserMessageComponent("world").render(80);
  const restore = installUserPrompts(() => palette, () => []);
  try {
    const component = new UserMessageComponent("hello");
    const second = new UserMessageComponent("world");
    const before = component.render(80);
    assert.equal(before.length, 1);
    assert.equal(component.render(80), before);
    palette = light;
    setThemeInstance(palette);
    component.invalidate();
    const after = component.render(80);
    assert.ok(after[0]!.includes(light.getFgAnsi("success")));
    assert.notEqual(after[0], before[0]);
    restore();
    restore();
    setThemeInstance(dark);
    assert.deepEqual(component.render(80), native);
    assert.deepEqual(second.render(80), nativeSecond);
    assert.deepEqual(new UserMessageComponent("hello").render(80), native);
  } finally { restore(); initTheme("dark"); }
});

test("untrusted prompt text is sanitized before Markdown rendering", () => {
  const session = SessionManager.inMemory();
  const restore = installUserPrompts(() => dark, () => session.getBranch());
  try {
    const injected = "\x1b[2Jhello \x1b]0;title\x07\x1b]8;;https://invalid\x1b\\link\x1b]8;;\x1b\\\u009b2J\u202eevil\u2066";
    let transformed = "";
    const component = new UserMessageComponent(injected, getMarkdownTheme(), 1, [
      (text) => { transformed = text; return text; },
    ]);
    const raw = component.render(120).join("\n");
    assert.match(plain(component, 120).join("\n"), /1> hello linkevil/);
    assert.equal(transformed, "hello linkevil");
    assert.doesNotMatch(raw, /\x1b\]0;|\x1b\]8;|https:\/\/invalid|title/);
    const withoutZonesAndTheme = raw.replace(/\x1b\]133;[ABC]\x07/g, "").replace(/\x1b\[[\d;]*m/g, "");
    assert.doesNotMatch(withoutZonesAndTheme, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
  } finally { restore(); }
});

test("explicit prompt scopes isolate foreign transcripts and never fall back to the active branch", () => {
  const session = SessionManager.inMemory();
  append(session, "parent 1");
  append(session, "parent 2");
  append(session, "parent 3");
  const restore = installUserPrompts(() => dark, () => session.getBranch());
  try {
    const child = withUserPromptIterations([1, 2], () => [
      new UserMessageComponent("child 1"),
      new UserMessageComponent("child 2"),
    ]);
    assert.deepEqual(child.map((component) => plain(component)), [
      centered(["1> child 1"]), centered(["2> child 2"]),
    ]);
    const extra = withUserPromptIterations([7], () => [
      new UserMessageComponent("scoped"),
      new UserMessageComponent("beyond"),
    ]);
    assert.deepEqual(extra.map((component) => plain(component)), [
      centered(["7> scoped"]), centered(["8> beyond"]),
    ]);
    const foreign = new UserMessageComponent("foreign", getMarkdownTheme(), 1, [], "foreign-id");
    assert.deepEqual(plain(foreign), centered(["1> foreign"]));
    assert.throws(() => withUserPromptIterations([9], () => { throw new Error("boom"); }));
    assert.deepEqual(plain(new UserMessageComponent("after throw")), centered(["4> after throw"]));
  } finally { restore(); }
});
