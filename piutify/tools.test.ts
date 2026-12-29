import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createEventBus,
  createReadToolDefinition,
  highlightCode,
  initTheme,
  Theme,
  ToolExecutionComponent,
  type AgentToolResult,
  type ExtensionAPI,
  type ToolRendererResolver,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  getCapabilities,
  Image,
  setCapabilities,
  Text,
  stripTerminalSequences,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { getThemeByName, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { contributeShellReceipts, SHELL_RECEIPTS, type ShellReceiptProvider } from "../qol/shell-receipts.ts";
import { contributeToolLabels, TOOL_LABELS, type ToolLabelProvider } from "../tool-labels.ts";
import { installCollapsedToolImages, registerToolReceipts } from "./tools.ts";

type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;

initTheme("dark");
assert.ok(getThemeByName("dark") instanceof Theme);
const builtins = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
const customNames = ["delegate", "mcp__read", "reader", "READ", "toString"];
const widths = [0, 1, 8, 80, 160];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH2QAAAAASUVORK5CYII=";
const previewHints = /more lines|earlier lines|more output available|to expand/;

function resolver(enabled = () => true, labelFor?: ToolLabelProvider, receiptFor?: ShellReceiptProvider): ToolRendererResolver {
  let registered: ToolRendererResolver | undefined;
  const starts: (() => void)[] = [];
  const api = new Proxy({
    events: createEventBus(),
    registerToolRenderer(value: ToolRendererResolver) {
      assert.equal(registered, undefined);
      registered = value;
    },
    on(event: string, handler: () => void) {
      assert.equal(event, "session_start");
      starts.push(handler);
    },
  }, {
    get(target, key) {
      assert.ok(Object.hasOwn(target, key), `unexpected api access: ${String(key)}`);
      return Reflect.get(target, key);
    },
  }) as unknown as ExtensionAPI;
  registerToolReceipts(api, enabled);
  if (labelFor) contributeToolLabels(api, labelFor);
  if (receiptFor) contributeShellReceipts(api, receiptFor);
  for (const start of starts) start();
  assert.ok(registered);
  return registered;
}

function output(text = "", details: unknown = undefined): Result & { isError: boolean } {
  return { content: [{ type: "text", text }], details, isError: false };
}

function plain(component: Component, width = 100): string[] {
  return component.render(width).map(stripTerminalSequences);
}

function gutter(lines: readonly string[]): string[] {
  return lines.length ? ["", ...lines.map((line) => "   │ " + line)] : [];
}

function assertBody(component: Component, lines: readonly string[], width = 100): void {
  assert.deepEqual(plain(component, width), gutter(lines));
}

function row(name: string, args: unknown = {}, downstream?: ToolRenderers, resolve = resolver()) {
  const renderers = resolve(name, () => downstream)!;
  const context: Context = {
    args, state: { foreign: "preserved" }, lastComponent: undefined,
    toolCallId: `${name}-call`, cwd: process.cwd(), invalidate() {},
    executionStarted: false, argsComplete: false, isPartial: true, expanded: false,
    showImages: true, isError: false, durationMs: undefined, outputPad: 1,
    keyText(key) { assert.equal(key, "app.tools.expand"); return "alt+o"; },
    keyHint() { return "alt+o to expand"; },
  };
  let call: Component | undefined;
  let result: Component | undefined;
  return {
    context,
    update(value?: Result, changes: Partial<Context> = {}) {
      Object.assign(context, changes);
      call = renderers.renderCall!(context.args, theme, { ...context, lastComponent: call });
      result = value ? renderers.renderResult!(value, {
        expanded: context.expanded, isPartial: context.isPartial,
      }, theme, { ...context, lastComponent: result }) : undefined;
      return { call, result };
    },
  };
}

function host(name: string, args: unknown, downstream?: ToolRenderers, resolve = resolver()) {
  const native = name === "read" ? createReadToolDefinition(process.cwd())
    : name === "edit" ? createEditToolDefinition(process.cwd()) : undefined;
  return new ToolExecutionComponent(name, "native", args, { outputPad: 1 }, resolve(name, () => downstream ?? native as ToolRenderers | undefined),
    { requestRender() {} } as unknown as TUI, process.cwd());
}

function mouse(x: number, y: number): TuiMouseEvent {
  return { type: "click", button: "left", x, y, screenX: x, screenY: y, width: 80, height: 50, shift: false, alt: false, ctrl: false };
}

test("registers only a renderer, chains once, and frames every name unless disabled", () => {
  let enabled = true;
  const resolve = resolver(() => enabled);
  const downstream: ToolRenderers = Object.freeze({ renderShell: "default", renderCall: () => new Text("original") });
  let calls = 0;
  const next = () => { calls++; return downstream; };
  for (const name of [...builtins, ...customNames]) {
    const before = calls;
    assert.equal(resolve(name, next)?.renderShell, "self");
    assert.equal(calls, before + 1);
    assert.equal(resolve(name, () => undefined)?.renderShell, "self");
  }
  enabled = false;
  for (const name of [...builtins, ...customNames]) {
    const wrapped = resolve(name, next);
    if (name === "bash" || name === "powershell") {
      assert.notEqual(wrapped, downstream);
      assert.equal(wrapped?.renderShell, downstream.renderShell);
      assert.notEqual(wrapped?.renderResult, downstream.renderResult);
      assert.ok(resolve(name, () => undefined)?.renderCall);
    } else {
      assert.notEqual(wrapped, downstream);
      assert.equal(wrapped?.renderShell, downstream.renderShell);
      assert.equal(wrapped?.renderResult, downstream.renderResult);
      assert.equal(resolve(name, () => undefined)?.renderCall, undefined);
    }
  }
  enabled = true;
  assert.notEqual(resolve("delegate", next), downstream);
  assert.equal(downstream.renderShell, "default");
});

test("collapsed calls are one summary line and collapsed results are empty for every status", () => {
  const source = Array.from({ length: 25 }, (_, i) => `  output ${i}`).join("\n");
  for (const name of [...builtins, ...customNames]) {
    const tool = row(name, { path: "a.ts", command: "build", content: source });
    for (const status of [
      { isPartial: true, isError: false, glyph: "·" },
      { isPartial: false, isError: false, glyph: "✓" },
      { isPartial: false, isError: true, glyph: "×" },
    ]) {
      const frame = tool.update(output(source), status);
      assert.equal(plain(frame.call).length, 1);
      assert.ok(plain(frame.call)[0]!.startsWith(` ${status.glyph} `));
      assert.deepEqual(plain(frame.result!), []);
      assert.doesNotMatch(plain(frame.call).join("\n"), /output 0|output 24/);
      assert.doesNotMatch(plain(frame.call).join("\n"), previewHints);
    }
  }
});

test("headers retain tool subjects and styling while ordinary shell headers show only the command", () => {
  for (const [name, args, expected] of [
    ["read", { path: "src/a.ts" }, "read src/a.ts"],
    ["bash", { command: "npm test" }, "npm test"],
    ["powershell", { command: "Get-ChildItem" }, "Get-ChildItem"],
    ["edit", { file_path: "src/a.ts" }, "edit src/a.ts"],
    ["write", { path: "src/a.ts" }, "write src/a.ts"],
    ["grep", { pattern: "todo", path: "src" }, "grep todo in src"],
    ["find", { pattern: "*.ts" }, "find *.ts"],
    ["ls", {}, "ls ."],
    ["delegate", {}, "delegate"],
    ["mcp__docs__query", { query: "usage" }, "mcp__docs__query usage"],
  ] as const) {
    const frame = row(name, args).update(output("ok"), { isPartial: false, durationMs: 1280 });
    assert.deepEqual(plain(frame.call), [` ✓ ${expected}`]);
    const header = frame.call.render(100)[0]!;
    assert.ok(header.includes(theme.fg("success", "✓")));
    if (name !== "bash" && name !== "powershell") assert.ok(header.includes(theme.fg("accent", theme.bold(name))));
    assert.doesNotMatch(header, /1\.3s|1280ms|lines|[╭╰│]/);
  }
  const read = row("read", { path: "src/a.ts" }).update(output(), { isPartial: false });
  assert.ok(read.call.render(100)[0]!.includes(theme.fg("dim", "src/a.ts")));
});

test("headers skip empty and non-string subjects to the next candidate", () => {
  for (const [name, args, expected] of [
    ["read", { path: "", file_path: "src/a.ts" }, "read src/a.ts"],
    ["read", { path: 42, file_path: "src/a.ts" }, "read src/a.ts"],
    ["edit", { path: "   ", file_path: "src/a.ts" }, "edit src/a.ts"],
    ["write", { path: null, file_path: "src/a.ts" }, "write src/a.ts"],
    ["grep", { pattern: "", query: "todo", path: "", file_path: "src" }, "grep todo in src"],
    ["find", { pattern: 42, query: "*.ts", path: 42, file_path: "src" }, "find *.ts in src"],
    ["grep", { pattern: "", query: "", path: "src" }, "grep … in src"],
    ["mcp__docs__query", { command: "", path: "src/app.ts", query: "ignored" }, "mcp__docs__query src/app.ts"],
    ["mcp__docs__query", { command: 42, path: "", file_path: "b.ts", query: "ignored" }, "mcp__docs__query b.ts"],
    ["bash", { command: "", cmd: "echo cmd" }, "echo cmd"],
    ["powershell", { command: 42, cmd: "", script: "Get-ChildItem" }, "Get-ChildItem"],
  ] as const) {
    const frame = row(name, args).update(output("ok"), { isPartial: false });
    assert.deepEqual(plain(frame.call), [` ✓ ${expected}`]);
  }
});

test("prototype-named custom tools stay custom and never reach native factories", () => {
  for (const name of ["constructor", "__proto__", "hasOwnProperty", "valueOf", "toString"]) {
    const tool = row(name, { command: "run" });
    const frame = tool.update(output("ok"), { isPartial: false, expanded: true });
    assert.deepEqual(plain(frame.call)[0], ` ✓ ${name} run`);
    assert.ok(plain(frame.result!).some((line) => line.trimEnd() === "   │ ok"));
    assert.deepEqual(plain(row(name, {}).update(output("ok"), { isPartial: false }).call), [` ✓ ${name}`]);
  }
});

test("custom headers always use argument subjects even when downstream call renderers exist", () => {
  const downstream: ToolRenderers = { renderCall: () => new Text("specialized call", 0, 0) };
  for (const [args, detail] of [
    [{ command: "run", path: "ignored.ts", query: "ignored" }, "run"],
    [{ path: "a.ts", query: "ignored" }, "a.ts"],
    [{ file_path: "b.ts", pattern: "ignored" }, "b.ts"],
    [{ query: "question", action: "ignored" }, "question"],
    [{ pattern: "*.ts" }, "*.ts"],
    [{ action: "inspect" }, "inspect"],
    [{}, ""],
  ] as const) {
    const tool = row("mcp__docs__query", args, downstream);
    for (const expanded of [false, true, false]) {
      const frame = tool.update(output(), { expanded, isPartial: false });
      assert.equal(plain(frame.call)[0], ` ✓ mcp__docs__query${detail ? ` ${detail}` : ""}`);
      assert.equal(plain(frame.call).some((line) => line.trimEnd() === "   │ specialized call"), expanded);
    }
  }
});

test("tool labels and receipts collect independently and preserve prior providers on failure", () => {
  const bus = createEventBus();
  let failLabels = false;
  let failReceipts = false;
  let customDetail = "first";
  let receiptPath = "a.txt";
  const events = {
    emit(channel: string, payload: unknown) {
      if (failLabels && channel === TOOL_LABELS) throw new Error("label collection failed");
      if (failReceipts && channel === SHELL_RECEIPTS) throw new Error("receipt collection failed");
      bus.emit(channel, payload);
    },
    on: bus.on,
    clear: bus.clear,
  };
  let renderers: ToolRendererResolver | undefined;
  const starts: (() => void)[] = [];
  const api = {
    events,
    registerToolRenderer(value: ToolRendererResolver) { renderers = value; },
    on(event: string, handler: () => void) {
      assert.equal(event, "session_start");
      starts.push(handler);
    },
  } as unknown as ExtensionAPI;
  registerToolReceipts(api, () => true);
  assert.ok(renderers);
  const resolve = renderers;
  contributeToolLabels(api, (name) => name === "custom" ? { name: "custom", detail: customDetail } : undefined);
  contributeShellReceipts(api, (name) => name === "bash" ? { kind: "edit", tool: "bash", path: receiptPath, added: 1 } : undefined);
  const start = () => { for (const handler of starts) handler(); };
  const header = (name: string, args: unknown) =>
    plain(row(name, args, undefined, resolve).update(output(), { argsComplete: true, isPartial: false }).call)[0];

  failReceipts = true;
  start();
  assert.equal(header("custom", { command: "run" }), " ✓ custom first");
  assert.equal(header("bash", { command: "echo hi" }), " ✓ echo hi");

  failReceipts = false;
  start();
  assert.equal(header("bash", { command: "echo hi" }), " ✓ edit a.txt ≈ +1 · via bash");

  failReceipts = true;
  customDetail = "second";
  contributeToolLabels(api, (name) => name === "powershell" ? { name: "powershell", detail: "label" } : undefined);
  start();
  assert.equal(header("custom", { command: "run" }), " ✓ custom second");
  assert.equal(header("powershell", { command: "Get-ChildItem" }), " ✓ powershell label");
  assert.equal(header("bash", { command: "echo hi" }), " ✓ edit a.txt ≈ +1 · via bash");

  failReceipts = false;
  failLabels = true;
  receiptPath = "b.txt";
  contributeToolLabels(api, (name) => name === "find" ? { name: "find", detail: "new" } : undefined);
  start();
  assert.equal(header("find", { pattern: "*.ts" }), " ✓ find *.ts");
  assert.equal(header("bash", { command: "echo hi" }), " ✓ edit b.txt ≈ +1 · via bash");

  failLabels = false;
  start();
  assert.equal(header("find", { pattern: "*.ts" }), " ✓ find new");
});

test("contributed completed-call labels override shell and custom summaries without losing details", () => {
  const args = Object.freeze({ command: "rewrite source", query: "fallback question" });
  const resolve = resolver(() => true, (name, input) => {
    assert.equal(input, args);
    return name === "bash" || name === "powershell" || name === "custom"
      ? { name: "edit", detail: "src/a.py ≈ +2 -1 · via helper" } : undefined;
  });
  for (const name of ["bash", "powershell", "custom"]) {
    const tool = row(name, args, { renderCall: () => new Text("native call", 0, 0) }, resolve);
    assert.doesNotMatch(plain(tool.update().call).join("\n"), /≈|via helper/);
    for (const expanded of [false, true, false]) {
      const frame = tool.update(output("done"), { argsComplete: true, isPartial: false, expanded });
      assert.equal(plain(frame.call)[0], " ✓ edit src/a.py ≈ +2 -1 · via helper");
      assert.ok(frame.call.render(100)[0]!.includes(theme.fg("success", "+2")));
      assert.ok(frame.call.render(100)[0]!.includes(theme.fg("error", "-1")));
      assert.equal(plain(frame.call).some((line) => line.trimEnd() === "   │ native call"), expanded);
    }
  }
});

test("structured shell receipts own presentation without parsing label text", () => {
  const args = Object.freeze({ command: "fixture" });
  const resolve = resolver(() => true, (_name, input) => {
    assert.equal(input, args);
    return { name: "edit", detail: "must not be parsed" };
  }, (name, input) => {
    assert.equal(input, args);
    return name === "bash" ? { kind: "edit", tool: "bash", path: "src/a.ts", added: 4, removed: 2 } : undefined;
  });
  for (const expanded of [false, true, false]) {
    const frame = row("bash", args, { renderCall: () => new Text("native call", 0, 0) }, resolve)
      .update(output("done"), { argsComplete: true, isPartial: false, expanded });
    assert.equal(plain(frame.call)[0], " ✓ edit src/a.ts ≈ +4 -2 · via bash");
    assert.ok(frame.call.render(100)[0]!.includes(theme.fg("success", "+4")));
    assert.ok(frame.call.render(100)[0]!.includes(theme.fg("error", "-2")));
    assert.equal(plain(frame.call).some((line) => line.trimEnd() === "   │ native call"), expanded);
  }
});

test("edit headers count raw numbered diff changes in the same frame as result rendering", () => {
  const args = Object.freeze({ path: "a.ts", oldText: "not the diff", newText: "not\nthe\ncount" });
  const diff = [
    "--- a/a.ts", "+++ b/a.ts", "@@ -10,2 +10,3 @@", " 9 unchanged",
    "-10 old value", "-11 other old value", "+10 new value", "+11 another value", "+12 ",
    "-unnumbered removal", "+unnumbered addition", " 13 context with +999 and -999",
  ].join("\n");
  const result = output("applied +900 -800", { diff });
  const saved = structuredClone(result);
  const tool = row("edit", args);
  const state = tool.context.state;
  const frame = tool.update(result, { isPartial: false });
  assert.deepEqual(plain(frame.call), [" ✓ edit a.ts +3 -2"]);
  assert.ok(frame.call.render(100)[0]!.includes(theme.fg("success", "+3")));
  assert.ok(frame.call.render(100)[0]!.includes(theme.fg("error", "-2")));
  assert.deepEqual(plain(frame.result!), []);
  assert.equal(tool.context.state, state);
  assert.equal(state.foreign, "preserved");
  assert.deepEqual(result, saved);
  const next = tool.update(output("applied", { diff: "- 20 removed\n+ 20 replacement\n+ 21 extra" }), { isPartial: false });
  assert.deepEqual(plain(next.call), [" ✓ edit a.ts +2 -1"]);
  assert.deepEqual(plain(next.result!), []);
  const other = row("edit", { path: "b.ts" }).update(output("applied"), { isPartial: false });
  assert.deepEqual(plain(other.call), [" ✓ edit b.ts"]);
});

test("expanded fallback output retains every line without preview limits or expand hints", () => {
  const lines = Array.from({ length: 25 }, (_, i) => `${" ".repeat(i % 4)}line ${i}`);
  for (const name of [...builtins.filter((name) => !["read", "write", "edit"].includes(name)), ...customNames]) {
    const tool = row(name);
    for (const expanded of [false, true, false, true]) {
      const frame = tool.update(output(lines.join("\n")), { isPartial: false, expanded });
      assertBody(frame.result!, expanded ? lines : []);
      assert.doesNotMatch(plain(frame.result!).join("\n"), previewHints);
    }
    assertBody(tool.update(output(), { expanded: true }).result!, []);
  }
});

test("expanded read and write fallbacks retain syntax, numbering, whitespace, and original inputs", () => {
  const lines = ["package sidebar", "", "import (", '    "context"', '\t"fmt"', "", "    // keep  spaces", "  value := 1", "  value++", ")", "eleventh", "twelfth"];
  const args = Object.freeze({ path: "sidebar.go", offset: 98 });
  const result = output(lines.join("\n") + "\n");
  const original = structuredClone(result);
  Object.freeze(result.content[0]);
  Object.freeze(result.content);
  Object.freeze(result);
  const tool = row("read", args);
  const frame = tool.update(result, { isPartial: false, expanded: true });
  assertBody(frame.result!, lines.map((line, i) => `${String(98 + i).padStart(3)}  ${line.replace(/\t/g, "   ")}`));
  assert.ok(frame.result!.render(100)[1]!.includes(highlightCode("package sidebar", "go")[0]!));
  assert.deepEqual(result, original);
  assert.equal(tool.context.state.foreign, "preserved");
  const content = ["", "  const a = 1;", "", ...Array.from({ length: 12 }, (_, i) => `    next(${i});`)];
  const writeArgs = Object.freeze({ path: "a.ts", content: content.join("\n") + "\n" });
  const write = row("write", writeArgs).update(output("Successfully wrote file"), { isPartial: false, expanded: true });
  assertBody(write.result!, content.map((line, i) => `${String(i + 1).padStart(2)}  ${line}`));
  assert.doesNotMatch(plain(write.result!).join("\n"), /Successfully wrote|more lines|to expand/);
});

test("expanded read fallbacks distinguish unread file lines and reject invalid offsets", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  const tool = row("read", { path: "a.ts", offset: 41 });
  const result = output(`${lines.join("\n")}\n\n[200 more lines in file. Use offset=53 to continue.]`);
  for (const expanded of [false, true, false]) {
    const frame = tool.update(result, { isPartial: false, expanded });
    assertBody(frame.result!, expanded ? [...lines.map((line, i) => `${41 + i}  ${line}`), "…(200 unread lines in file)"] : []);
    assert.doesNotMatch(plain(frame.result!).join("\n"), previewHints);
  }
  for (const offset of [undefined, null, -2, 0, 1.5, NaN, Infinity, "40"]) {
    const frame = row("read", { path: "a.txt", offset }).update(output("first"), { isPartial: false, expanded: true });
    assertBody(frame.result!, ["1  first"]);
  }
});

test("errors and partial updates keep current summary status and full expanded diagnostics", () => {
  const diagnostics = ["permission denied", "    at open()", "", ...Array.from({ length: 18 }, (_, i) => `  diagnostic ${i}`), "final diagnostic"];
  for (const name of [...builtins, ...customNames]) {
    const tool = row(name, { path: "file.ts", content: "should not show", command: "exit 1" });
    let frame = tool.update(output("  first"));
    assert.match(plain(frame.call)[0]!, /· /);
    assertBody(frame.result!, []);
    for (const expanded of [false, true, false]) {
      frame = tool.update(output(diagnostics.join("\n")), { isPartial: false, isError: true, expanded });
      assert.ok(frame.call.render(100)[0]!.includes(theme.fg("error", "×")));
      assertBody(frame.result!, expanded ? diagnostics : []);
      if (expanded) assert.ok(frame.result!.render(100)[2]!.includes(theme.fg("error", "    at open()")));
    }
    frame = tool.update(output(), { expanded: true });
    assertBody(frame.result!, ["tool failed"]);
    frame = tool.update(undefined, { isError: false, isPartial: true, expanded: false });
    assert.match(plain(frame.call)[0]!, /· /);
    assert.doesNotMatch(plain(frame.call)[0]!, /✓|×/);
    frame = tool.update(output("done"), { isPartial: false });
    assert.match(plain(frame.call)[0]!, /✓ /);
    assertBody(frame.result!, []);
  }
});

test("failed shell host rows hide collapsed diagnostics and expand the complete output and exit status", () => {
  const lines = [...Array.from({ length: 20 }, (_, i) => `build step ${i}`), "fatal: compilation failed", "", "Command exited with code 2"];
  for (const name of ["bash", "powershell"]) {
    const tool = host(name, { command: "build" });
    tool.updateResult({ ...output(lines.join("\n")), isError: true });
    for (const expanded of [false, true, false]) {
      tool.setExpanded(expanded);
      const rendered = plain(tool);
      assert.deepEqual(rendered.slice(0, 2), ["", " × build"]);
      assert.deepEqual(rendered.slice(2), gutter(expanded ? lines : []));
      assert.doesNotMatch(rendered.join("\n"), previewHints);
    }
  }
});

test("untrusted fallback text cannot inject terminal controls or alter source whitespace", () => {
  const injected = "\x1b[2J\x1b[31m\x1b]0;injected\x07\x1b]8;;https://invalid\x1b\\link\x1b]8;;\x1b\\\u009b2J\x1bPprivate\x1b\\\u009dtitle\u009c\u202efile.ts";
  const result = output(`  before  ${injected}\r\n\tchild\x00\x07\n\n    last\x1b]unfinished`);
  const saved = structuredClone(result);
  const frame = row("read", { path: injected }).update(result, { isPartial: false, expanded: true });
  assert.deepEqual(plain(frame.call), [" ✓ read linkfile.ts"]);
  assertBody(frame.result!, ["1    before  linkfile.ts", "2     child", "3  ", "4      last"]);
  for (const component of [frame.call, frame.result!]) {
    const text = component.render(200).join("\n").replace(/\x1b\[[\d;]*m/g, "");
    assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
    assert.doesNotMatch(text, /injected|https:\/\/invalid|private|title|unfinished/);
  }
  assert.deepEqual(result, saved);
  for (const name of ["\x1b]0;injected\x07mcp__docs\nquery", ""]) {
    assert.doesNotMatch(plain(row(name).update().call)[0]!, /injected|undefined/);
  }
});

test("tool renderer classes fit tiny and wide Unicode columns without expand hints", () => {
  const unicode = "界🙂e\u0301/".repeat(30);
  for (const name of ["read", "write", "edit", "bash", "delegate"]) {
    for (const outputPad of [0, 1, 100]) {
      const tool = row(name, { path: unicode + ".ts", content: unicode, command: unicode, pattern: unicode });
      for (const expanded of [false, true]) {
        const frame = tool.update(output("    " + unicode + "\n\n" + unicode,
          name === "edit" ? { diff: `-1 ${unicode}\n+1 ${unicode}` } : undefined), { isPartial: false, outputPad, expanded });
        for (const width of widths) {
          assert.equal(frame.call.render(width).length, width ? 1 : 0);
          if (!expanded) assert.deepEqual(frame.result!.render(width), []);
          for (const line of [...frame.call.render(width), ...frame.result!.render(width)]) assert.ok(visibleWidth(line) <= width, `${name} at ${width}`);
          assert.doesNotMatch(plain(frame.result!, width).join("\n"), previewHints);
        }
      }
    }
  }
});

test("custom downstream slots run while collapsed and retain payloads, shared state, and independent caches", () => {
  for (const name of ["delegate", "mcp__docs__query", "custom"]) {
    const args = Object.freeze({ tasks: [{ id: "child" }], query: "question" });
    const result: Result = { content: [{ type: "text", text: "raw fallback must not replace specialized results" }, { type: "image", data: png, mimeType: "image/png" }], details: {} };
    let call: Text | undefined;
    let body: Text | undefined;
    let shared: Context["state"];
    let calls = 0;
    let results = 0;
    const callLines = Array.from({ length: 14 }, (_, i) => `child task ${i}`);
    const resultLines = Array.from({ length: 25 }, (_, i) => `specialized detail ${i}`);
    const downstream: ToolRenderers = {
      renderShell: "self",
      renderCall(input, currentTheme, context) {
        assert.equal(input, args);
        assert.equal(context.args, args);
        assert.equal(currentTheme, theme);
        assert.equal(context.state.foreign, "preserved");
        shared ??= context.state;
        assert.equal(context.state, shared);
        assert.equal(context.lastComponent, call);
        context.state.shared = "from call";
        calls++;
        call ??= new Text("", 0, 0);
        call.setText(callLines.map((line) => theme.fg("warning", line)).join("\n"));
        return call;
      },
      renderResult(value, options, currentTheme, context) {
        assert.equal(value, result);
        assert.equal(context.args, args);
        assert.equal(currentTheme, theme);
        assert.equal(context.state, shared);
        assert.equal(context.state.shared, "from call");
        assert.equal(context.lastComponent, body);
        assert.equal(options.expanded, context.expanded);
        assert.equal(options.isPartial, context.isPartial);
        assert.equal(context.showImages, !context.expanded);
        assert.equal(context.outputPad, 1);
        results++;
        body ??= new Text("", 0, 0);
        body.setText(resultLines.map((line) => theme.fg("accent", line)).join("\n"));
        return body;
      },
    };
    const tool = row(name, args, downstream);
    for (const expanded of [false, true, false, true]) {
      const frame = tool.update(result, { expanded, isPartial: false, showImages: !expanded });
      assert.deepEqual(plain(frame.call).map((line) => line.trimEnd()), [` ✓ ${name} question`, ...gutter(expanded ? callLines : [])]);
      assert.deepEqual(plain(frame.result!).map((line) => line.trimEnd()), gutter(expanded ? resultLines : []));
      assert.doesNotMatch([...plain(frame.call), ...plain(frame.result!)].join("\n"), previewHints);
      if (expanded) {
        assert.ok(frame.call.render(80)[2]!.includes(theme.fg("warning", "child task 0")));
        assert.ok(frame.result!.render(80)[1]!.includes(theme.fg("accent", "specialized detail 0")));
      }
    }
    assert.equal(calls, 4);
    assert.equal(results, 4);
  }
});

test("downstream component caches survive collapse, reset on failure, and never cross tool calls", () => {
  const call = new Text("native call", 0, 0);
  const result = new Text("native result", 0, 0);
  const calls: (Component | undefined)[] = [];
  const results: (Component | undefined)[] = [];
  let failing = false;
  const tool = row("custom", { query: "question" }, {
    renderCall(_args, _theme, context) {
      calls.push(context.lastComponent);
      if (failing) throw new Error("call failed");
      return call;
    },
    renderResult(_result, _options, _theme, context) {
      results.push(context.lastComponent);
      if (failing) throw new Error("result failed");
      return result;
    },
  });
  for (const expanded of [true, false, true]) tool.update(output("fallback"), { expanded });
  assert.deepEqual(calls, [undefined, call, call]);
  assert.deepEqual(results, [undefined, result, result]);
  failing = true;
  const failed = tool.update(output("fallback"));
  assert.deepEqual(plain(failed.call), [" · custom question"]);
  assertBody(failed.result!, ["fallback"]);
  failing = false;
  tool.update(output("fallback"));
  assert.equal(calls.at(-1), undefined);
  assert.equal(results.at(-1), undefined);
  tool.update(output("fallback"), { toolCallId: "different-call" });
  assert.equal(calls.at(-1), undefined);
  assert.equal(results.at(-1), undefined);
});

test("fallbacks narrow malformed SDK arguments, content, and diff details without changing them", () => {
  for (const args of [null, undefined, 42, "path", true, [], Symbol("args")]) {
    for (const details of [null, 42, [], { truncation: "invalid" }, { imageUnsupportedByModel: { name: "invalid" } }]) {
      const value = output("kept", details);
      const saved = structuredClone(value);
      const tool = row("read", args);
      for (const expanded of [false, true]) {
        const frame = tool.update(value, { isPartial: false, expanded });
        assert.deepEqual(plain(frame.call), [" ✓ read …"]);
        assertBody(frame.result!, expanded ? ["1  kept"] : []);
        assert.deepEqual(value, saved);
      }
    }
  }
  for (const diff of [undefined, null, 42, [], {}]) {
    const malformed = { content: [null, { type: "text", text: 42 }, { type: "text", text: "kept" }], details: { diff } } as unknown as Result;
    const saved = structuredClone(malformed);
    const tool = row("edit", { path: "a.ts" });
    const collapsed = tool.update(malformed, { isPartial: false });
    assert.deepEqual(plain(collapsed.call), [" ✓ edit a.ts"]);
    assertBody(collapsed.result!, []);
    const expanded = tool.update(malformed, { expanded: true });
    assertBody(expanded.result!, ["kept"]);
    assert.deepEqual(malformed, saved);
  }
});

test("actual custom hosts expose only collapsed summaries and expand complete specialized slots on click", () => {
  for (const name of ["delegate", "mcp__docs__query", "custom"]) {
    const args = Object.freeze({ tasks: [{ id: "task-a" }], query: "task-a" });
    const seen: boolean[] = [];
    const downstream: ToolRenderers = {
      renderCall(input, _theme, context) {
        assert.equal(input, args);
        const text = context.lastComponent as Text | undefined ?? new Text("", 0, 0);
        text.setText("specialized task-a");
        return text;
      },
      renderResult(_result, options, currentTheme, context) {
        seen.push(options.expanded);
        const text = context.lastComponent as Text | undefined ?? new Text("", 0, 0);
        text.setText(Array.from({ length: 25 }, (_, i) => currentTheme.fg("warning", `  specialized ${i}`)).join("\n"));
        return text;
      },
    };
    const tool = host(name, args, downstream);
    tool.updateResult({ ...output("raw output"), isError: false });
    for (const expanded of [false, true, false]) {
      tool.setExpanded(expanded);
      const lines = plain(tool, 120);
      assert.equal(lines[1], ` ✓ ${name} task-a`);
      if (!expanded) assert.deepEqual(lines, ["", ` ✓ ${name} task-a`]);
      assert.equal(lines.some((line) => line.trimEnd() === "   │ specialized task-a"), expanded);
      assert.equal(lines.some((line) => line.trimEnd() === "   │   specialized 24"), expanded);
      assert.doesNotMatch(lines.join("\n"), /raw output/);
      assert.doesNotMatch(lines.join("\n"), previewHints);
    }
    tool.render(80);
    assert.equal(tool.handleMouse(mouse(1, 1))?.handled, true);
    assert.match(plain(tool, 80).join("\n"), /specialized 24/);
    assert.ok(seen.includes(true) && seen.includes(false));
  }
});

test("missing or failing downstream slots retain subject headers and full expanded fallbacks", () => {
  for (const downstream of [undefined, {}, { renderCall: () => { throw new Error("call renderer failed"); }, renderResult: () => { throw new Error("result renderer failed"); } }]) {
    const tool = host("mcp__missing__query", { query: "question" }, downstream);
    tool.updateResult({ ...output("diagnostic\n".repeat(30)), isError: true });
    assert.deepEqual(plain(tool), ["", " × mcp__missing__query question"]);
    tool.setExpanded(true);
    assert.equal(plain(tool).filter((line) => line.includes("diagnostic")).length, 30);
    assert.doesNotMatch(plain(tool).join("\n"), previewHints);
  }
  const callOnly = host("custom", { action: "inspect" }, { renderCall: () => new Text("custom call", 0, 0) });
  callOnly.updateResult({ ...output("fallback result"), isError: false });
  assert.deepEqual(plain(callOnly), ["", " ✓ custom inspect"]);
  callOnly.setExpanded(true);
  assert.match(plain(callOnly).join("\n"), /✓ custom inspect[\s\S]*│ custom call[\s\S]*│ fallback result/);
  const resultOnly = host("custom", { action: "inspect" }, { renderResult: () => new Text("custom result", 0, 0) });
  resultOnly.updateResult({ ...output("raw"), isError: false });
  assert.deepEqual(plain(resultOnly), ["", " ✓ custom inspect"]);
  resultOnly.setExpanded(true);
  assert.match(plain(resultOnly).join("\n"), /✓ custom inspect[\s\S]*│ custom result/);
  assert.doesNotMatch(plain(resultOnly).join("\n"), /│ raw/);
});

test("collapsed downstream components receive no rendering, focus, keyboard, or mouse input", () => {
  let renders = 0;
  let input = "";
  let received: TuiMouseEvent | undefined;
  const child = {
    focused: false, wantsKeyRelease: true, capturesViewportInput: true,
    render() { renders++; return ["hidden child"]; },
    invalidate() {},
    handleInput(value: string) { input = value; },
    handleMouse(event: TuiMouseEvent) { received = event; return { handled: true }; },
  };
  let calls = 0;
  let results = 0;
  const tool = row("delegate", { query: "question" }, {
    renderCall() { calls++; return child; },
    renderResult() { results++; return child; },
  });
  for (const expanded of [false, true, false]) {
    const frame = tool.update(output("raw"), { expanded, isPartial: false });
    if (expanded) {
      frame.call.render(80);
      frame.result!.render(80);
      continue;
    }
    const before = renders;
    assert.deepEqual(plain(frame.call), [" ✓ delegate question"]);
    assertBody(frame.result!, []);
    for (const component of [frame.call, frame.result!]) {
      const focused = component as Component & { focused: boolean };
      focused.focused = true;
      assert.equal(child.focused, false);
      assert.equal(focused.focused, false);
      assert.equal(component.wantsKeyRelease ?? false, false);
      assert.equal(component.capturesViewportInput ?? false, false);
      component.handleInput?.("key");
      assert.equal(component.handleMouse?.(mouse(5, 2)), undefined);
    }
    assert.equal(renders, before);
    assert.equal(input, "");
    assert.equal(received, undefined);
  }
  assert.equal(calls, 3);
  assert.equal(results, 3);
});

test("expanded framing forwards lifecycle, focus, keyboard, and local mouse coordinates", () => {
  let invalidations = 0;
  let input = "";
  let received: TuiMouseEvent | undefined;
  const child = {
    focused: false, wantsKeyRelease: true, capturesViewportInput: true,
    render: () => [theme.fg("accent", "child")],
    invalidate() { invalidations++; },
    handleInput(value: string) { input = value; },
    handleMouse(event: TuiMouseEvent) { received = event; return { handled: true }; },
  };
  const tool = row("delegate", {}, { renderCall: () => child });
  const frame = tool.update(undefined, { expanded: true });
  frame.call.render(80);
  const focused = frame.call as Component & { focused: boolean };
  focused.focused = true;
  assert.equal(child.focused, true);
  assert.equal(focused.focused, true);
  assert.equal(frame.call.wantsKeyRelease, true);
  assert.equal(frame.call.capturesViewportInput, true);
  frame.call.handleInput!("key");
  assert.equal(input, "key");
  assert.equal(frame.call.handleMouse!(mouse(5, 2))?.handled, true);
  assert.ok(received);
  assert.equal(received.x, 0);
  assert.equal(received.y, 0);
  assert.equal(received.width, 74);
  assert.equal(frame.call.handleMouse!(mouse(3, 2)), undefined);
  const before = invalidations;
  frame.call.invalidate();
  assert.equal(invalidations, before + 1);
});

test("actual native edits keep same-frame diff counts and complete native output across expansion", () => {
  const diff = ["-1 original", ...Array.from({ length: 30 }, (_, i) => `+${i + 1} line ${i + 1}`)].join("\n");
  const tool = host("edit", { path: "a.ts", edits: [] });
  tool.updateResult({ ...output("applied", { diff }), isError: false });
  assert.deepEqual(plain(tool), ["", " ✓ edit a.ts +30 -1"]);
  for (const expanded of [true, false, true, false]) {
    tool.setExpanded(expanded);
    const lines = plain(tool);
    assert.equal(lines[1], " ✓ edit a.ts +30 -1");
    if (!expanded) assert.deepEqual(lines, ["", " ✓ edit a.ts +30 -1"]);
    assert.equal(lines.some((line) => line.includes("original")), expanded);
    assert.equal(lines.some((line) => line.includes("line 30")), expanded);
    assert.doesNotMatch(lines.join("\n"), previewHints);
  }
  tool.updateResult({ ...output("    permission denied"), isError: true });
  assert.equal(plain(tool).length, 2);
  assert.match(plain(tool)[1]!, /× edit a.ts/);
  tool.setExpanded(true);
  assert.match(plain(tool).join("\n"), /× edit a.ts[\s\S]*permission denied/);
});

test("actual native reads hide collapsed content and expand every highlighted line", () => {
  const source = ['const answer = "hello";', ...Array.from({ length: 24 }, (_, i) => `  next(${i});`)];
  const tool = host("read", { path: "a.ts", offset: 20 });
  tool.updateResult({ ...output(source.join("\n")), isError: false });
  for (const expanded of [false, true, false]) {
    tool.setExpanded(expanded);
    const lines = plain(tool);
    assert.equal(lines[1], " ✓ read a.ts");
    if (!expanded) assert.deepEqual(lines, ["", " ✓ read a.ts"]);
    else {
      assert.ok(tool.render(100).join("\n").includes(highlightCode(source[0]!, "typescript")[0]!));
      for (const line of source) assert.ok(lines.some((rendered) => rendered.trimEnd().endsWith(line)));
    }
    assert.doesNotMatch(lines.join("\n"), previewHints);
  }
});

test("expanded native built-in calls render their title once", () => {
  const read = host("read", { path: "a.ts", offset: 20 });
  read.updateResult({ ...output("file line"), isError: false });
  read.setExpanded(true);
  const readLines = plain(read, 120);
  assert.equal(readLines.filter((line) => line.includes("read a.ts")).length, 1);
  assert.ok(readLines.some((line) => line.trimEnd().endsWith("file line")));

  const edit = host("edit", { path: "a.ts", edits: [] });
  edit.updateResult({ ...output("applied", { diff: "-1 old\n+1 new" }), isError: false });
  edit.setExpanded(true);
  const editLines = plain(edit, 120);
  assert.equal(editLines.filter((line) => line.includes("edit a.ts")).length, 1);
  assert.ok(editLines.some((line) => line.includes("-1 old")));
  assert.ok(editLines.some((line) => line.includes("+1 new")));
});

test("native host image rows and spacers appear only when expanded with the image helper installed", () => {
  const capabilities = getCapabilities();
  const cleanup = installCollapsedToolImages(() => true);
  try {
    for (const protocol of ["kitty", "iterm2"] as const) {
      setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
      const sequence = protocol === "kitty" ? /\x1b_G/ : /\x1b\]1337;File=/;
      for (const name of ["read", "delegate", "mcp__image", "custom"]) {
        const result: Result = { content: [
          { type: "text", text: Array.from({ length: 15 }, (_, i) => `Read image note ${i}`).join("\n") },
          { type: "image", data: png, mimeType: "image/png" },
        ], details: name === "read" ? { imageUnsupportedByModel: "text-only-model" } : undefined };
        const original = structuredClone(result);
        const tool = host(name, { path: "a.png" });
        tool.updateResult({ ...result, isError: false });
        for (const expanded of [false, true, false, true]) {
          tool.setExpanded(expanded);
          if (!expanded) assert.deepEqual(plain(tool, 160), ["", ` ✓ ${name} a.png`]);
          for (const width of [8, 40, 120]) {
            const rendered = tool.render(width).join("\n");
            if (expanded) assert.match(rendered, sequence);
            else assert.doesNotMatch(rendered, sequence);
          }
          if (expanded && name === "read") assert.match(plain(tool, 160).join("\n"), /does not support images/);
        }
        tool.setShowImages(false);
        assert.doesNotMatch(tool.render(120).join("\n"), sequence);
        tool.setShowImages(true);
        assert.match(tool.render(120).join("\n"), sequence);
        assert.deepEqual(result, original);
      }
    }
  } finally {
    cleanup();
    cleanup();
    setCapabilities(capabilities);
  }
});

test("disabled image suppression keeps native behavior and responds to the enabled callback", () => {
  const capabilities = getCapabilities();
  let enabled = false;
  const cleanup = installCollapsedToolImages(() => enabled);
  try {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const tool = host("read", { path: "a.png" }, undefined, resolver(() => false));
    tool.updateResult({ content: [{ type: "image", data: png, mimeType: "image/png" }], details: undefined, isError: false });
    assert.match(tool.render(120).join("\n"), /\x1b_G/);
    enabled = true;
    tool.setExpanded(false);
    assert.doesNotMatch(tool.render(120).join("\n"), /\x1b_G/);
    tool.setExpanded(true);
    assert.match(tool.render(120).join("\n"), /\x1b_G/);
    enabled = false;
    tool.setExpanded(false);
    assert.match(tool.render(120).join("\n"), /\x1b_G/);
  } finally {
    cleanup();
    setCapabilities(capabilities);
  }
});

test("image helper teardown is idempotent, restores native rows, and leaves later installations intact", () => {
  const capabilities = getCapabilities();
  const cleanup = installCollapsedToolImages(() => true);
  try {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
    const tool = host("custom", { path: "a.png" });
    tool.updateResult({ content: [{ type: "image", data: png, mimeType: "image/png" }], details: undefined, isError: false });
    assert.deepEqual(plain(tool), ["", " ✓ custom a.png"]);
    cleanup();
    cleanup();
    tool.setExpanded(false);
    assert.match(tool.render(120).join("\n"), /\x1b_G/);
    const nextCleanup = installCollapsedToolImages(() => true);
    try {
      cleanup();
      tool.setExpanded(false);
      assert.deepEqual(plain(tool), ["", " ✓ custom a.png"]);
    } finally {
      nextCleanup();
      nextCleanup();
    }
    tool.setExpanded(false);
    assert.match(tool.render(120).join("\n"), /\x1b_G/);
  } finally {
    cleanup();
    setCapabilities(capabilities);
  }
});

test("specialized inline images are hidden collapsed and retain all protocol and reserved rows expanded", () => {
  const capabilities = getCapabilities();
  try {
    for (const protocol of ["kitty", "iterm2"] as const) {
      setCapabilities({ images: protocol, trueColor: true, hyperlinks: false });
      const image = new Image(png, "image/png", { fallbackColor: (text) => text }, { maxHeightCells: 30 }, { widthPx: 20, heightPx: 400 });
      const native = new Container();
      native.addChild(new Text(theme.fg("warning", "image caption"), 0, 0));
      native.addChild(image);
      const tool = row("custom", {}, { renderResult: () => native });
      for (const expanded of [false, true, false]) {
        const frame = tool.update(output("image"), { expanded });
        const rendered = frame.result!.render(80);
        if (!expanded) assert.deepEqual(rendered, []);
        else {
          const childLines = native.render(74);
          assert.ok(childLines.length > 10);
          assert.equal(rendered.length, childLines.length + 1);
          for (let i = 0; i < childLines.length; i++) assert.ok(rendered[i + 1]!.endsWith(childLines[i]!));
        }
        assert.doesNotMatch(plain(frame.result!).join("\n"), previewHints);
      }
    }
  } finally { setCapabilities(capabilities); }
});

test("theme invalidation refreshes cached summaries, expanded gutters, highlighting, and diffs", () => {
  const frames = [
    row("read", { path: "a.ts" }).update(output('const a = "value";\n' + "next();\n".repeat(12)), { isPartial: false, expanded: true }),
    row("edit", { path: "a.ts" }).update(output("applied", { diff: "-1 old\n+1 new" }), { isPartial: false, expanded: true }),
  ];
  const collapsed = row("read", { path: "b.ts" }).update(output("hidden"), { isPartial: false });
  const components = [...frames.flatMap((frame) => [frame.call, frame.result!]), collapsed.call];
  const before = components.map((component) => component.render(80));
  const saved = before.map((lines) => [...lines]);
  try {
    initTheme("light");
    components.forEach((component, index) => {
      component.invalidate();
      const after = component.render(80);
      assert.notDeepEqual(after, before[index]);
      assert.deepEqual(after.map(stripTerminalSequences), before[index]!.map(stripTerminalSequences));
      assert.deepEqual(before[index], saved[index]);
      assert.notEqual(after, before[index]);
    });
  } finally { initTheme("dark"); }
});

test("native built-in renderer slots compose independently with downstream overrides", () => {
  const nativeRead = createReadToolDefinition(process.cwd());
  let resultCalls = 0;
  const resultOverride = {
    ...nativeRead,
    renderResult(_result: Result, _options: unknown, _theme: unknown, context: Context) {
      resultCalls++;
      const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      text.setText("custom result");
      return text;
    },
  } as unknown as ToolRenderers;
  const read = host("read", { path: "a.ts" }, resultOverride);
  read.updateResult(output("native text"));
  for (const expanded of [false, true, false, true]) {
    read.setExpanded(expanded);
    const lines = plain(read, 120);
    assert.equal(lines[1], " ✓ read a.ts");
    if (!expanded) assert.deepEqual(lines, ["", " ✓ read a.ts"]);
    else {
      assert.ok(lines.some((line) => line.includes("custom result")));
      assert.ok(!lines.some((line) => line.includes("native text")));
    }
  }
  assert.equal(resultCalls, 2);

  let callCalls = 0;
  const callOverride = {
    ...nativeRead,
    renderCall(_args: unknown, _theme: unknown, context: Context) {
      callCalls++;
      const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      text.setText("custom call");
      return text;
    },
  } as unknown as ToolRenderers;
  const inverse = host("read", { path: "a.ts" }, callOverride);
  inverse.updateResult(output("file body"));
  for (const expanded of [false, true, false, true]) {
    inverse.setExpanded(expanded);
    const lines = plain(inverse, 120);
    assert.equal(lines[1], " ✓ read a.ts");
    if (!expanded) assert.deepEqual(lines, ["", " ✓ read a.ts"]);
    else {
      assert.ok(lines.some((line) => line.includes("custom call")));
      assert.ok(lines.some((line) => line.trimEnd().endsWith("file body")));
    }
  }
  assert.equal(callCalls, 2);
});

test("disabled shell result fallbacks sanitize terminal controls and preserve text lines", () => {
  const injected = "\x1b[2J\x1b[31mred\x1b[0m\x1b]0;title\x07\u202eafter\x1b]8;;https://invalid\x1b\\link\x1b]8;;\x1b\\\n\u009b2Jsecond";
  const frame = row("bash", { command: "echo ok >> out" }, undefined, resolver(() => false))
    .update(output(`before ${injected}`), { isPartial: false, expanded: true });
  const lines = frame.result!.render(200);
  assert.deepEqual(lines.map((line) => line.trimEnd()), ["before redafterlink", "second"]);
  const text = lines.join("\n");
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
  assert.doesNotMatch(text, /title|https:\/\/invalid/);
});

test("disabled shell fallback components stay isolated across concurrent rows", () => {
  const downstream: ToolRenderers = {
    renderCall(input, _theme, context) {
      const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      text.setText(`native ${(input as { command: string }).command}`);
      return text;
    },
    renderResult(result, _options, _theme, context) {
      const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      text.setText(`result ${(result.content[0] as { text: string }).text}`);
      return text;
    },
  };
  const renderers = resolver(() => false)("bash", () => downstream)!;
  const make = (toolCallId: string, command: string) => new ToolExecutionComponent(
    "bash", toolCallId, { command }, { outputPad: 1 }, renderers, { requestRender() {} } as unknown as TUI, process.cwd(),
  );
  const first = make("first-call", "first");
  const second = make("second-call", "second");
  first.updateResult(output("first output"));
  second.updateResult(output("second output"));
  first.setExpanded(true);
  second.setExpanded(true);
  const firstText = plain(first, 120).join("\n");
  const secondText = plain(second, 120).join("\n");
  assert.match(firstText, /native first/);
  assert.match(firstText, /result first output/);
  assert.doesNotMatch(firstText, /native second|result second output/);
  assert.match(secondText, /native second/);
  assert.match(secondText, /result second output/);
  assert.doesNotMatch(secondText, /native first|result first output/);
});

test("disabled shell result wrappers receive the same canonical argument view as calls", () => {
  const alias = Object.freeze({ cmd: "echo hi > a.txt", timeout_seconds: "5" });
  const expected = { command: "echo hi > a.txt", timeout: 5 };
  const callViews: unknown[] = [];
  const resultViews: unknown[] = [];
  const downstream: ToolRenderers = {
    renderCall(input, _theme, context) {
      callViews.push(input, context.args);
      return new Text(`native $ ${(input as { command: string }).command}`, 0, 0);
    },
    renderResult(_result, _options, _theme, context) {
      resultViews.push(context.args);
      return new Text(`result $ ${(context.args as { command: string }).command}`, 0, 0);
    },
  };
  const frame = row("bash", alias, downstream, resolver(() => false)).update(output("done"), { isPartial: false, expanded: true });
  assert.deepEqual(callViews, [expected, expected]);
  assert.deepEqual(resultViews, [expected]);
  assert.deepEqual(plain(frame.result!).map((line) => line.trimEnd()), ["result $ echo hi > a.txt"]);
});

test("shell aliases share one canonical view across headers, native slots, labels, and receipts", () => {
  const alias = Object.freeze({ cmd: "echo hi > a.txt", timeout_seconds: "5" });
  const expected = { command: "echo hi > a.txt", timeout: 5 };
  const plainAlias = row("bash", alias).update(output("done"), { isPartial: false });
  assert.deepEqual(plain(plainAlias.call), [" ✓ echo hi > a.txt"]);

  const downstreamSeen: unknown[] = [];
  const downstream: ToolRenderers = {
    renderCall(input, _theme, context) {
      downstreamSeen.push(input, context.args);
      return new Text(`native $ ${(input as { command: string }).command}`, 0, 0);
    },
  };
  const nativeView = row("bash", alias, downstream);
  assert.deepEqual(plain(nativeView.update(output("done"), { isPartial: false }).call), [" ✓ echo hi > a.txt"]);
  const expanded = nativeView.update(output("done"), { isPartial: false, expanded: true });
  assert.ok(plain(expanded.call).some((line) => line.trimEnd() === "   │ native $ echo hi > a.txt"));
  assert.equal(downstreamSeen.length, 2);
  for (const input of downstreamSeen) {
    assert.deepEqual(input, expected);
    assert.notEqual(input, alias);
  }

  const receiptViews: unknown[] = [];
  const receipts = resolver(() => true, undefined, (name, input) => {
    assert.equal(name, "bash");
    receiptViews.push(input);
    return { kind: "edit", tool: "bash", path: "a.txt", added: 1, removed: 2 };
  });
  const receipt = row("bash", alias, { renderCall: () => new Text("native", 0, 0) }, receipts)
    .update(output("done"), { argsComplete: true, isPartial: false });
  assert.deepEqual(plain(receipt.call), [" ✓ edit a.txt ≈ +1 -2 · via bash"]);
  assert.equal(receiptViews.length, 1);
  assert.deepEqual(receiptViews[0], expected);

  const labelViews: unknown[] = [];
  const labels = resolver(() => true, (name, input) => {
    assert.equal(name, "bash");
    labelViews.push(input);
    return { name: "bash", detail: "canonical" };
  });
  const labelled = row("bash", alias, undefined, labels)
    .update(output("done"), { argsComplete: true, isPartial: false });
  assert.deepEqual(plain(labelled.call), [" ✓ bash canonical"]);
  assert.equal(labelViews.length, 1);
  assert.deepEqual(labelViews[0], expected);

  const canonical = Object.freeze({ command: "npm test", timeout: 5 });
  let canonicalIdentity = false;
  row("bash", canonical, undefined, resolver(() => true, (_name, input) => {
    canonicalIdentity = input === canonical;
    return undefined;
  })).update(output("done"), { argsComplete: true, isPartial: false });
  assert.equal(canonicalIdentity, true);

  for (const [args, detail] of [
    [{ script: "echo script" }, "echo script"],
    [{ command: "canonical", cmd: "alias" }, "canonical"],
    [{ cmd: "echo still", timeout_seconds: "never" }, "echo still"],
  ] as const) {
    assert.deepEqual(plain(row("powershell", args).update(output("done"), { isPartial: false }).call), [` ✓ ${detail}`]);
  }

  const bash = createBashToolDefinition(process.cwd());
  const hostView = new ToolExecutionComponent("bash", "alias-host", alias, { outputPad: 1 },
    resolver()("bash", () => bash as ToolRenderers), { requestRender() {} } as unknown as TUI, process.cwd());
  hostView.setExpanded(true);
  assert.ok(plain(hostView, 120).some((line) => line.includes("$ echo hi > a.txt")));
  const disabledHost = new ToolExecutionComponent("bash", "alias-disabled", alias, { outputPad: 1 },
    resolver(() => false)("bash", () => bash as ToolRenderers), { requestRender() {} } as unknown as TUI, process.cwd());
  assert.ok(plain(disabledHost, 120).some((line) => line.includes("$ echo hi > a.txt")));
});
