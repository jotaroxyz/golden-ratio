import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, SessionManager, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { PiutifySidebar, sidebarContext, sidebarCost, viewSidebarSession, type SidebarAction, type SidebarData } from "./sidebar.ts";
import { installUserPrompts } from "./user.ts";
import { sectionLine } from "../tui/chrome.ts";


initTheme("dark");
const plain = (component: Component, width = 32) => component.render(width).map(stripTerminalSequences);
const mouse = (x: number, y: number, type: TuiMouseEvent["type"] = "click", width = 32): TuiMouseEvent => ({
  type, button: "left", x, y, screenX: x, screenY: y, width, height: 24, shift: false, alt: false, ctrl: false,
});

function fixture(height = 24) {
  const actions: SidebarAction[] = [];
  let unfocused = false;
  let renders = 0;
  const sidebar = new PiutifySidebar(() => theme, () => height, () => { renders++; }, (action) => actions.push(action), () => { unfocused = true; });
  const sessions = (["done", "running", "failed"] as const).map((state, index) => ({
    state, id: String(index), cwd: "/work/current", name: `${state} 界🙂e\u0301`, updatedAt: 100 + index,
  }));
  const data: SidebarData = {
    cwd: "/work/current", elapsed: 65000, working: false, turns: 4, model: "Example Model", thinking: "high",
    context: "32.8% (42,000) $0.12", statuses: "",
    projects: Array.from({ length: 6 }, (_, index) => ({ cwd: `/work/project-${index}`, updatedAt: index, sessions: index === 0 ? sessions : [] })),
  };
  sidebar.update(data);
  return {
    sidebar, data, actions, resize(value: number) { height = value; },
    get unfocused() { return unfocused; }, get renders() { return renders; },
  };
}

test("sidebar uses borderless groups, muted labels, solid rules and colored status marks", () => {
  const { sidebar } = fixture();
  const lines = plain(sidebar);
  const rendered = sidebar.render(32);
  assert.equal(lines[0], "          work/current");
  assert.match(lines[1]!, /^ 1m 5s\s+4 turns$/);
  assert.equal(visibleWidth(lines[1]!), 32, "turn count ends at the right edge");
  assert.equal(lines[2]!.trim(), "");
  assert.match(lines[3]!, /^ ◇ Example Model\s+high$/);
  assert.equal(lines[4], "   32.8% (42,000) $0.12");
  assert.equal(lines[5]!.trim(), "");
  assert.match(lines[6]!, /^ projects ─+$/);
  assert.equal(lines[7], " project-0");
  assert.match(lines[8]!, /  ✓ done/);
  assert.match(lines[9]!, /  ● running/);
  assert.match(lines[10]!, /  × failed/);
  assert.equal(visibleWidth(lines[6]!), 32, "solid section rule reaches the sidebar edge");
  for (const [index, color] of [[8, "success"], [9, "warning"], [10, "error"]] as const) {
    assert.ok(rendered[index]!.includes(theme.getFgAnsi(color)));
    assert.ok(rendered[index]!.includes(theme.fg("muted", `${["done", "running", "failed"][index - 8]} 界🙂e\u0301`)), "session labels stay muted");
  }
  assert.ok(rendered[0]!.includes(theme.bold(lines[0].slice(1))));
  for (const index of [1, 4, 23]) assert.ok(rendered[index]!.includes(theme.getFgAnsi("dim")));
  assert.ok(lines.every((line) => !line.includes("│") && !/^ (model|controls)\b/.test(line)));
  assert.equal(lines[23]!.trim(), "");
  assert.doesNotMatch(lines.join("\n"), /palette|hide/);
  assert.equal(lines.length, 24);
  assert.equal(lines.filter((line) => /project-\d/.test(line)).length, 6);
});

test("child session names carry a marker so they stay distinct from same-named records", () => {
  const f = fixture();
  const sessions = [
    { id: "parent", cwd: "/work/current", name: "worker", state: "running" as const, updatedAt: 200 },
    { id: "child", cwd: "/work/current", name: "worker", state: "running" as const, updatedAt: 100, child: true as const },
  ];
  f.sidebar.update({ ...f.data, projects: [{ cwd: "/work/current", updatedAt: 200, sessions }] });
  const lines = plain(f.sidebar);
  assert.equal(lines[8]!.trim(), "● worker");
  assert.equal(lines[9]!.trim(), "● ↳ worker");
});

test("sidebar caches arrays, invalidates focus/themes/content, and fits narrow Unicode terminals", () => {
  const { sidebar, data } = fixture();
  const cached = sidebar.render(32);
  assert.equal(sidebar.render(32), cached);
  const saved = [...cached];
  sidebar.focused = true;
  assert.notEqual(sidebar.render(32), cached);
  assert.ok(sidebar.render(32)[3]!.includes(theme.getBgAnsi("selectedBg")));
  sidebar.update({ ...data, cwd: "/work/界🙂e\u0301", turns: 1, statuses: "persona\nsecond\tline\x1b[2J" });
  for (const width of [0, 1, 2, 3, 8, 16, 25, 28, 32, 60]) {
    const lines = plain(sidebar, width);
    if (width >= 16) {
      const path = lines[0]!;
      assert.equal(path.trim(), "work/界🙂e\u0301");
      const left = /^ */.exec(path)![0].length;
      const right = width - visibleWidth(path);
      assert.ok(Math.abs(left - right) <= 1, "path stays centered in terminal columns after resizing");
      assert.match(lines[1]!, /1 turn$/);
      assert.equal(visibleWidth(lines[1]!), width, "turn count stays at the right edge after resizing");
    }
    for (const line of sidebar.render(width)) {
      assert.ok(visibleWidth(line) <= width);
      assert.doesNotMatch(stripTerminalSequences(line), /[\r\n\t]/);
      assert.ok(!line.includes("\x1b[2J"));
    }
  }
  assert.deepEqual(cached, saved, "previously returned arrays remain intact");
  sidebar.update(undefined);
  assert.deepEqual(sidebar.render(32), []);
});

test("mouse and keyboard retain model, thinking and session targets; the bottom row has no controls", () => {
  const f = fixture();
  f.sidebar.render(32);
  f.sidebar.handleMouse(mouse(1, 3));
  f.sidebar.handleMouse(mouse(31, 3));
  f.sidebar.handleMouse(mouse(1, 8));
  assert.equal(f.sidebar.handleMouse(mouse(1, 23)), undefined);
  assert.equal(f.sidebar.handleMouse(mouse(31, 23)), undefined);
  assert.deepEqual(f.actions.map((action) => action.type), ["model", "thinking", "session"]);
  assert.equal(f.sidebar.handleMouse(mouse(3, 3, "press"))?.handled, true);
  const keyboard = fixture();
  keyboard.sidebar.focused = true;
  keyboard.sidebar.render(32);
  keyboard.sidebar.handleInput("\r");
  keyboard.sidebar.handleInput("\x1b[B");
  keyboard.sidebar.render(32);
  keyboard.sidebar.handleInput("\r");
  assert.deepEqual(keyboard.actions.map((action) => action.type), ["model", "thinking"]);
  keyboard.sidebar.handleInput("\x1b");
  assert.ok(keyboard.unfocused);
});

test("input resolves current actions by identity before render and falls back when selection is removed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  t.after(() => f.sidebar.update(undefined));
  f.sidebar.focused = true;
  f.sidebar.render(32);
  f.sidebar.handleInput("\x1b[B");
  f.sidebar.handleInput("\x1b[B");
  const selected = { ...f.data.projects[0]!, updatedAt: 1000 };
  const projects = [...f.data.projects].reverse().map((project) => project.cwd === selected.cwd ? selected : project);
  f.sidebar.update({ ...f.data, projects });
  f.sidebar.handleInput("\r");
  assert.deepEqual(f.actions, [{ type: "project", project: selected }]);

  f.actions.length = 0;
  const remaining = projects.filter((project) => project.cwd !== selected.cwd);
  f.sidebar.update({ ...f.data, projects: remaining });
  f.sidebar.handleInput("\r");
  assert.deepEqual(f.actions, [{ type: "model" }]);
  f.sidebar.handleMouse(mouse(2, 7));
  t.mock.timers.tick(549);
  assert.equal(f.actions.length, 1, "updated project clicks still wait for the double-click window");
  t.mock.timers.tick(1);
  assert.deepEqual(f.actions, [{ type: "model" }, { type: "project", project: remaining[0] }]);

  f.sidebar.handleMouse(mouse(2, 7));
  f.sidebar.update({ ...f.data, projects: remaining.slice(1) });
  t.mock.timers.tick(550);
  assert.equal(f.actions.length, 2, "removing a project cancels its pending preview");
});

test("mouse hit-testing rebuilds geometry for a resized event before render", () => {
  const f = fixture();
  f.sidebar.render(32);
  assert.equal(f.sidebar.handleMouse(mouse(16, 3, "click", 20))?.handled, true);
  assert.deepEqual(f.actions, [{ type: "thinking" }]);
});

test("keyboard paging and visible navigation use current height before render", () => {
  const f = fixture();
  f.sidebar.render(32);
  f.resize(12);
  f.sidebar.handleInput("\x1b[6~");
  for (let step = 0; step < 10; step++) f.sidebar.handleInput("\x1b[B");
  f.sidebar.handleInput("\r");
  assert.deepEqual(f.actions, [{ type: "project", project: f.data.projects[4] }]);

  f.resize(4);
  f.sidebar.handleInput("\r");
  assert.equal(f.actions.length, 1, "hidden actions cannot be activated");
  f.resize(8);
  f.sidebar.handleInput("\r");
  assert.deepEqual(f.actions.at(-1), { type: "model" });
});

test("project clicks preview once; double-clicks open a terminal without opening a preview", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  t.after(() => f.sidebar.update(undefined));
  f.sidebar.render(32);
  f.sidebar.handleMouse(mouse(2, 7, "press"));
  f.sidebar.handleMouse({ ...mouse(2, 7), clickCount: 1 });
  t.mock.timers.tick(500);
  assert.deepEqual(f.actions, [], "a preview waits for the double-click window");
  f.sidebar.handleMouse(mouse(2, 7, "press"));
  f.sidebar.handleMouse({ ...mouse(2, 7), clickCount: 2 });
  assert.deepEqual(f.actions, [{ type: "terminal", cwd: "/work/project-0" }]);
  f.sidebar.handleMouse({ ...mouse(2, 7), clickCount: 3 });
  t.mock.timers.tick(1000);
  assert.equal(f.actions.length, 1, "double- and triple-clicks do not leave a preview pending");

  f.sidebar.handleMouse(mouse(2, 7));
  t.mock.timers.tick(550);
  assert.deepEqual(f.actions.at(-1), { type: "project", project: f.data.projects[0] });
  assert.equal(f.actions.length, 2);
});

test("project previews cancel on keyboard, scrolling, and teardown; Shift+Enter opens a terminal", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.sidebar.render(32);
  f.sidebar.handleMouse(mouse(2, 7));
  f.sidebar.handleInput("\x1b[13;2u");
  assert.deepEqual(f.actions, [{ type: "terminal", cwd: "/work/project-0" }]);
  t.mock.timers.tick(1000);
  assert.equal(f.actions.length, 1);
  f.sidebar.handleInput("\r");
  assert.equal(f.actions.at(-1)?.type, "project", "Enter still previews a selected project immediately");
  f.sidebar.handleMouse(mouse(2, 7));
  f.sidebar.handleMouse({ ...mouse(2, 8, "wheel"), wheelDelta: 1 });
  t.mock.timers.tick(1000);
  assert.equal(f.actions.length, 2);
  f.sidebar.handleMouse(mouse(2, 7));
  f.sidebar.update(undefined);
  t.mock.timers.tick(1000);
  assert.equal(f.actions.length, 2, "shutdown cannot open a preview against the replacement context");
});

test("working spinner slides along the bottom, bounces, and stops while idle without mutating cached output", () => {
  const f = fixture();
  const idle = f.sidebar.render(8);
  f.sidebar.animate();
  assert.equal(f.sidebar.render(8), idle);
  assert.equal(f.renders, 0, "idle sidebars request no animation frames");
  f.sidebar.update({ ...f.data, working: true });
  const first = f.sidebar.render(8);
  const saved = [...first];
  const positions = [plain(f.sidebar, 8).at(-1)!.indexOf("===")];
  for (let step = 0; step < 8; step++) {
    f.sidebar.animate();
    const frame = f.sidebar.render(8);
    assert.equal(f.sidebar.render(8), frame, "unchanged frames remain cached");
    positions.push(plain(f.sidebar, 8).at(-1)!.indexOf("==="));
  }
  assert.deepEqual(positions, [1, 2, 3, 4, 5, 4, 3, 2, 1]);
  assert.deepEqual(first, saved);
  assert.equal(f.sidebar.handleMouse(mouse(2, 23)), undefined, "the spinner has no click targets");
  f.sidebar.update(f.data);
  assert.equal(plain(f.sidebar, 8).at(-1)!.trim(), "");
  const stopped = f.sidebar.render(8);
  const renders = f.renders;
  f.sidebar.animate();
  assert.equal(f.sidebar.render(8), stopped);
  assert.equal(f.renders, renders);
});

test("working spinner stays on the last row and within bounds after width and height changes", () => {
  for (const height of [1, 4, 8, 12, 24]) {
    const f = fixture(height);
    f.sidebar.update({ ...f.data, working: true });
    for (const width of [1, 2, 3, 8, 25, 28, 60]) {
      f.sidebar.animate();
      const lines = plain(f.sidebar, width);
      assert.equal(lines.length, height);
      assert.equal(lines.at(-1)!.trim(), "=".repeat(Math.min(3, width - 1)));
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      assert.equal(f.sidebar.handleMouse(mouse(1, height - 1)), undefined);
    }
  }
});

test("project overflow scrolls independently, keeping metadata and the spinner row fixed", () => {
  const f = fixture(12);
  f.sidebar.render(32);
  assert.match(plain(f.sidebar)[7]!, /project-0/);
  f.sidebar.handleMouse({ ...mouse(3, 8, "wheel"), wheelDelta: 100 });
  assert.match(plain(f.sidebar)[10]!, /project-5/);
  assert.match(plain(f.sidebar)[0]!, /work\/current/);
  assert.equal(plain(f.sidebar)[11]!.trim(), "");
  f.sidebar.handleInput("\x1b[5~");
  assert.match(plain(f.sidebar)[7]!, /done/);
});

test("context omits the maximum, handles unknown usage, and costs include native session usage sources", () => {
  assert.equal(sidebarContext({ getContextUsage: () => ({ tokens: 42000, percent: 32.8125, contextWindow: 128000 }) } as ExtensionContext, 0.12345), "32.8% (42,000) $0.12");
  assert.equal(sidebarContext({ getContextUsage: () => undefined } as unknown as ExtensionContext, 0), "?% (?) $0");
  const usage = { cost: { total: 1 } };
  const entries = [
    { type: "usage", usage }, { type: "compaction", usage }, { type: "branch_summary", usage },
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "message", message: { role: "user" } },
    { type: "usage", usage: { cost: { total: NaN } } },
  ] as SessionEntry[];
  assert.equal(sidebarCost(entries), 5);
  for (const width of [0, 1, 2, 8, 32]) assert.equal(visibleWidth(sectionLine("projects 界", width)), width);
});

test("project preview timer cancels when the sidebar loses focus", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.sidebar.focused = true;
  f.sidebar.render(32);
  f.sidebar.handleMouse(mouse(2, 7));
  f.sidebar.focused = false;
  t.mock.timers.tick(1000);
  assert.deepEqual(f.actions, []);
});

test("viewed session prompts number from the viewed transcript rather than the active branch", async () => {
  const active = SessionManager.inMemory();
  for (let index = 0; index < 3; index++) active.appendMessage({ role: "user", content: `active ${index}`, timestamp: 1000 + index });
  const root = await mkdtemp(join(tmpdir(), "piutify-prompts-"));
  try {
    const viewed = SessionManager.create(root, root);
    viewed.appendMessage({ role: "user", content: "viewed first", timestamp: 1000 });
    viewed.appendMessage({ role: "user", content: "viewed second", timestamp: 2000 });
    const file = viewed.getSessionFile()!;
    const restore = installUserPrompts(() => theme, () => active.getBranch());
    try {
      let lines: string[] = [];
      const ctx = {
        ui: {
          async custom(factory: any) {
            const component = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, KeybindingsManager.create(), () => {});
            lines = plain(component, 80);
            component.handleInput("\x1b");
          },
        },
      } as unknown as ExtensionContext;
      await viewSidebarSession(ctx, file, () => {});
      assert.deepEqual(lines.filter((line) => /> viewed/.test(line)).map((line) => line.trim()),
        ["1> viewed first", "2> viewed second"]);
      assert.doesNotMatch(lines.join("\n"), /4> viewed/);
    } finally { restore(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("viewing uses native messages, acknowledges after rendering, and never rewrites the source transcript", async () => {
  const root = await mkdtemp(join(tmpdir(), "piutify-view-"));
  try {
    const manager = SessionManager.create(root, root);
    manager.appendMessage({ role: "user", content: "saved question", timestamp: 1000 });
    const file = manager.getSessionFile()!;
    const original = await readFile(file, "utf8");
    let viewed = 0;
    let closed = false;
    const ctx = {
      ui: {
        async custom(factory: any, options: any) {
          assert.equal(options.overlay, true);
          const component = factory({ terminal: { rows: 24 }, requestRender() {} }, theme, KeybindingsManager.create(), () => { closed = true; });
          assert.equal(viewed, 0);
          assert.match(plain(component, 60).join("\n"), /saved question/);
          assert.equal(viewed, 1);
          component.render(60);
          assert.equal(viewed, 1);
          component.handleMouse(mouse(2, 5, "click", 20));
          for (const line of plain(component, 20)) assert.ok(visibleWidth(line) <= 20, "mouse resize refreshes the title width");
          component.handleInput("\x1b");
        },
      },
    } as unknown as ExtensionContext;
    await viewSidebarSession(ctx, file, () => { viewed++; });
    assert.ok(closed);
    assert.equal(await readFile(file, "utf8"), original);
    await writeFile(file, "invalid\n");
    await assert.rejects(viewSidebarSession(ctx, file, () => { viewed++; }), /invalid session/);
    assert.equal(viewed, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
