import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createBashToolDefinition, createEventBus, createPowerShellToolDefinition, initTheme, ToolExecutionComponent,
  type AgentToolResult, type ExtensionAPI, type ToolRendererResolver, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { registerToolReceipts } from "../piutify/tools.ts";
import { collectToolLabels } from "../tool-labels.ts";
import { collectShellReceipts, registerShellEditCounts } from "./shell-receipts.ts";

initTheme("dark");
const command = String.raw`python3 - <<'PY'
from pathlib import Path
path = Path('src/a.py')
text = path.read_text().replace('private-old', 'private-new\nsecond')
path.write_text(text)
PY`;

function fixture(previews = true, shellFirst = false) {
  const state = { enabled: true, active: true };
  const starts: (() => void)[] = [];
  const resolvers: ToolRendererResolver[] = [];
  const api = new Proxy({
    events: createEventBus(),
    on(event: string, handler: () => void) {
      assert.equal(event, "session_start");
      starts.push(handler);
    },
    registerToolRenderer(resolver: ToolRendererResolver) { resolvers.push(resolver); },
  }, {
    get(target, key) {
      assert.ok(state.active, `stale runtime access: ${String(key)}`);
      assert.ok(Object.hasOwn(target, key), `unexpected api access: ${String(key)}`);
      return Reflect.get(target, key);
    },
  }) as unknown as ExtensionAPI;
  if (shellFirst) {
    registerShellEditCounts(api, () => state.enabled);
    registerToolReceipts(api, () => previews);
  } else {
    registerToolReceipts(api, () => previews);
    registerShellEditCounts(api, () => state.enabled);
  }
  assert.equal(resolvers.length, 1, "only the presentation layer registers a tool renderer");
  for (const start of starts) start();
  return {
    state,
    receiptFor: collectShellReceipts(api),
    labelFor: collectToolLabels(api),
    row(name: "bash" | "powershell", args: { command: string }, native?: ToolRenderers) {
      const base = native ?? (name === "bash" ? createBashToolDefinition(process.cwd()) : createPowerShellToolDefinition(process.cwd())) as ToolRenderers;
      const renderers = resolvers[0]!(name, () => base);
      return new ToolExecutionComponent(name, "shell-counts", args, { outputPad: 1 }, renderers,
        { requestRender() {} } as unknown as TUI, process.cwd());
    },
  };
}

function result(text = "(no output)", isError = false): AgentToolResult<unknown> & { isError: boolean } {
  return { content: [{ type: "text", text }], details: undefined, isError };
}

function plain(component: Component, width = 120): string {
  return component.render(width).map(stripTerminalSequences).join("\n");
}

for (const previews of [true, false]) {
  test(`shell counts compose with ${previews ? "piutify" : "native Pi"} and keep commands available on expansion`, () => {
    for (const name of ["bash", "powershell"] as const) {
      const f = fixture(previews);
      const args = Object.freeze({ command });
      const output = result();
      const saved = structuredClone(output);
      const tool = f.row(name, args);
      tool.setArgsComplete();
      tool.updateResult(output);
      for (const expanded of [false, true, false]) {
        tool.setExpanded(expanded);
        const text = plain(tool);
        if (!expanded || previews) assert.match(text, new RegExp(`✓ edit src/a\\.py ≈ \\+2 -1 · via ${name}`));
        assert.equal(text.includes("private-old"), expanded);
        assert.equal(text.includes("private-new"), expanded);
        for (const width of previews ? [1, 5, 20, 80, 160] : [5, 20, 80, 160]) {
          assert.ok(tool.render(width).every((line) => visibleWidth(line) <= width), `${name}, expanded=${expanded}, width=${width}`);
        }
      }
      assert.deepEqual(args, { command });
      assert.deepEqual(output, saved);
    }
  });

  test(`incomplete calls and read-only commands retain ${previews ? "piutify" : "native"} shell headers`, () => {
    const f = fixture(previews);
    const pending = f.row("bash", { command });
    assert.doesNotMatch(plain(pending), /≈|✓ edit/);
    pending.setArgsComplete();
    assert.match(plain(pending), /· edit src\/a\.py ≈ \+2 -1/);
    pending.updateResult(result());
    for (const read of ["npm test", `python -c "print('old'.replace('old', 'new'))"`]) {
      const tool = f.row("bash", { command: read });
      tool.setArgsComplete();
      tool.updateResult(result("done"));
      const text = plain(tool);
      assert.doesNotMatch(text, /≈|✓ edit/);
      assert.ok(text.includes(read));
    }
  });

  test(`counts remain estimates and errors preserve ${previews ? "piutify" : "native"} diagnostics`, () => {
    const f = fixture(previews);
    const unknown = f.row("bash", { command: `python -c "Path('a.py').write_text(generate())"` });
    unknown.setArgsComplete();
    unknown.updateResult(result());
    assert.match(plain(unknown), /✓ edit a\.py · via bash/);
    assert.doesNotMatch(plain(unknown), /≈|[+-]\d/);
    const tool = f.row("bash", { command });
    tool.setArgsComplete();
    tool.updateResult(result("permission denied\nCommand exited with code 1", true));
    assert.match(plain(tool), /× edit/);
    assert.doesNotMatch(plain(tool), /✓ edit/);
    for (const expanded of [false, true, false]) {
      tool.setExpanded(expanded);
      if (previews && !expanded) assert.doesNotMatch(plain(tool), /permission denied|Command exited/);
      else assert.match(plain(tool), /permission denied[\s\S]*Command exited with code 1/);
    }
  });

  test(`${previews ? "piutify" : "native"} labels track toggles and changed commands without accessing stale runtimes`, () => {
    const f = fixture(previews);
    const args = { command: "echo first > a.txt" };
    const tool = f.row("bash", args);
    tool.setArgsComplete();
    tool.updateResult(result());
    assert.match(plain(tool), /edit a\.txt ≈ \+1/);
    f.state.enabled = false;
    tool.setExpanded(true);
    tool.setExpanded(false);
    assert.match(plain(tool), /echo first > a\.txt/);
    assert.doesNotMatch(plain(tool), /via bash/);
    f.state.enabled = true;
    args.command = "printf 'one\\ntwo\\n' > b.txt";
    tool.updateArgs(args);
    assert.match(plain(tool), /edit b\.txt ≈ \+2/);
    f.state.active = false;
    for (const expanded of [true, false]) {
      tool.setExpanded(expanded);
      assert.doesNotThrow(() => tool.render(80));
    }
  });
}

test("native downstream slots keep their components, original arguments, state, output, and expansion", () => {
  const args = Object.freeze({ command });
  const output = result("native output");
  let call: Text | undefined;
  let body: Text | undefined;
  let shared: unknown;
  let calls = 0;
  const native: ToolRenderers = {
    renderCall(input, _theme, context) {
      assert.equal(input, args);
      assert.equal(context.lastComponent, call);
      shared ??= context.state;
      assert.equal(context.state, shared);
      call ??= new Text("original command", 0, 0);
      calls++;
      return call;
    },
    renderResult(value, _options, _theme, context) {
      assert.deepEqual(value.content, output.content);
      assert.equal(context.lastComponent, body);
      assert.equal(context.state, shared);
      body ??= new Text("original result", 0, 0);
      return body;
    },
  };
  const tool = fixture(false).row("bash", args, native);
  tool.setArgsComplete();
  tool.updateResult(output);
  assert.match(plain(tool), /✓ edit[\s\S]*original result/);
  tool.setExpanded(true);
  assert.match(plain(tool), /original command[\s\S]*original result/);
  tool.setExpanded(false);
  assert.match(plain(tool), /✓ edit[\s\S]*original result/);
  assert.ok(calls >= 3);
});

test("inferred paths cannot inject terminal controls into native headers", () => {
  const tool = fixture(false).row("bash", { command: `echo text > 'a\x1b[31m\x07\u202efile.txt'` });
  tool.setArgsComplete();
  tool.updateResult(result());
  const text = plain(tool);
  assert.match(text, /edit a file\.txt ≈ \+1/);
  assert.ok([...text].every((char) => char === "\n" || char.charCodeAt(0) >= 32));
  assert.equal(text.includes("\u202e"), false);
});

test("shell edit inference exposes structured receipts and ignores registration order", () => {
  const args = { command: "echo first > a.txt" };
  const receipt = fixture().receiptFor("bash", args);
  assert.equal(receipt?.kind, "edit");
  assert.equal(receipt.tool, "bash");
  assert.equal(receipt.path, "a.txt");
  assert.equal(receipt.added, 1);
  assert.equal(receipt.removed, undefined);
  for (const shellFirst of [false, true]) {
    const tool = fixture(true, shellFirst).row("bash", { command });
    tool.setArgsComplete();
    tool.updateResult(result());
    assert.match(plain(tool), /✓ edit src\/a\.py ≈ \+2 -1 · via bash/);
  }
});


test("alias-shaped shell arguments produce receipts and labels", () => {
  const f = fixture();
  for (const [name, args] of [
    ["bash", { cmd: "echo first > a.txt" }],
    ["powershell", { script: "echo first > a.txt", timeout_seconds: "5" }],
  ] as const) {
    const receipt = f.receiptFor(name, args);
    assert.equal(receipt?.kind, "edit");
    assert.equal(receipt.path, "a.txt");
    assert.equal(receipt.added, 1);
    assert.deepEqual(f.labelFor(name, args), {
      name: "edit",
      detail: `a.txt ≈ +1 · via ${name}`,
    });
  }
});
