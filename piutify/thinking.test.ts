import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { validateThemeJson } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js";
import { getThemeByName, loadThemeFromPath, setThemeInstance, setThemeJsonValidator } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { installThinkingPanels } from "./thinking.ts";

setThemeJsonValidator(validateThemeJson);
initTheme("dark");
const dark = loadThemeFromPath(fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json", import.meta.url)));
const light = loadThemeFromPath(fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/light.json", import.meta.url)));
const message = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant", content, api: "openai-responses", provider: "fixture", model: "fixture", timestamp: 1000,
  stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const render = (component: Component, width = 80): [string, ...string[]] => {
  const [first, ...rest] = component.render(width).map(stripTerminalSequences);
  assert.ok(first !== undefined);
  return [first, ...rest];
};
const regions = (component: AssistantMessageComponent): [MouseRegion, ...MouseRegion[]] => {
  const [first, ...rest] = (component.children[0] as Container).children.filter((child) => child instanceof MouseRegion);
  assert.ok(first);
  return [first, ...rest];
};
const centered = (text: string, width = 80) => {
  const panelWidth = Math.max(1, Math.floor(width * 0.65));
  const margin = Math.floor((width - panelWidth) / 2);
  const left = Math.floor((panelWidth - visibleWidth(text)) / 2);
  return " ".repeat(margin + left) + text + " ".repeat(width - margin - left - visibleWidth(text));
};
const summaryText = (line: string | undefined) => {
  assert.ok(line !== undefined);
  return stripTerminalSequences(line).replace(/^─* ?| ?─*$/g, "").trim();
};
const noBackground = (line: string | undefined) => {
  assert.ok(line !== undefined);
  assert.doesNotMatch(line, /\x1b\[(?:48|4[0-7]|10[0-7])(?:;|m)/);
};
const click = (width = 80): TuiMouseEvent => ({
  type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 4, width, height: 4, shift: false, alt: false, ctrl: false,
});

for (const appearance of ["dark", "light"] as const) for (const mode of ["truecolor", "256color"] as const) test(`thinking has no background and expanded rules span its centered 65% width (${appearance}, ${mode})`, () => {
  const palette = loadThemeFromPath(fileURLToPath(new URL(`../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/${appearance}.json`, import.meta.url)), mode);
  const source = message([
    { type: "thinking", thinking: "  inspect **raw** `code`\n\n    preserve  indentation\n- a literal list" },
    { type: "text", text: "Normal **answer**." },
  ]);
  const original = structuredClone(source);
  const restore = installThinkingPanels(() => palette);
  try {
    const component = new AssistantMessageComponent(source, false, getMarkdownTheme(), "Thought", 1);
    const lines = component.render(80);
    const panel = regions(component)[0].render(80);
    assert.deepEqual(panel.map(stripTerminalSequences), [
      " ".repeat(14) + "Thinking " + "─".repeat(43) + " ".repeat(14),
      centered("inspect **raw** `code`"), centered(""),
      centered("    preserve  indentation"), centered("- a literal list"),
      " ".repeat(14) + "─".repeat(43) + " Thinking" + " ".repeat(14),
    ]);
    for (const line of panel) {
      noBackground(line);
      assert.equal(visibleWidth(line), 80);
      assert.doesNotMatch(line, /\x1b\[3m|\x1b\[1m/);
    }
    const normal = lines.find((line) => stripTerminalSequences(line).includes("Normal answer"))!;
    const normalOnly = new AssistantMessageComponent(message([{ type: "text", text: "Normal **answer**." }]), false, getMarkdownTheme(), "Thought", 1);
    assert.equal(normal, normalOnly.render(80).find((line) => stripTerminalSequences(line).includes("Normal answer")), "normal assistant Markdown retains native formatting");
    component.setHideThinkingBlock(true);
    const summary = regions(component)[0].render(80);
    assert.equal(summary.length, 1);
    assert.match(summaryText(summary[0]), /^inspect \*\*raw\*\* `code` +preserve  indentation.*…$/);
    assert.equal(visibleWidth(summary[0]!), 80);
    noBackground(summary[0]);
    assert.deepEqual(source, original);
  } finally { restore(); }
});

test("empty hidden labels leave only visible runs paired with their regions", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const source = message([
      { type: "thinking", thinking: "first" },
      { type: "text", text: "middle" },
      { type: "thinking", thinking: "second" },
    ]);
    const component = new AssistantMessageComponent(source, false, getMarkdownTheme(), "");
    const rendered = () => render(component).join("\n");
    assert.match(rendered(), /first[\s\S]*middle[\s\S]*second/);
    assert.equal(regions(component)[0].handleMouse(click())?.handled, true);
    assert.equal(regions(component).length, 1);
    assert.match(rendered(), /second/);
    assert.doesNotMatch(rendered(), /first/);

    component.setHideThinkingBlock(true);
    component.setHiddenThinkingLabel("Thinking…");
    assert.equal(regions(component).length, 2);
    assert.equal(regions(component)[1]!.handleMouse(click())?.handled, true);
    component.setHiddenThinkingLabel("");
    assert.equal(regions(component).length, 1);
    assert.match(rendered(), /second/);
    assert.doesNotMatch(rendered(), /first/);
  } finally { restore(); }
});

test("collapsed short thinking sits in the center of a full-width rule", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const component = new AssistantMessageComponent(message([{ type: "thinking", thinking: "inspect" }]), true);
    assert.deepEqual(render(regions(component)[0]), ["─".repeat(35) + " inspect " + "─".repeat(36)]);
    for (const width of [20, 79, 80, 120]) {
      const [line] = render(regions(component)[0], width);
      const left = line.indexOf("inspect");
      const right = width - left - "inspect".length;
      assert.ok(Math.abs(left - right) <= 1);
      assert.equal(visibleWidth(line), width);
    }
  } finally { restore(); }
});

test("thinking wraps without overflowing narrow Unicode terminals in either view", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const component = new AssistantMessageComponent(message([{ type: "thinking", thinking: "界🙂e\u0301 ".repeat(12) + "\n\n  last" }]), false, getMarkdownTheme(), "Thought", 2);
    for (const hidden of [false, true]) {
      component.setHideThinkingBlock(hidden);
      for (const width of [1, 2, 3, 8, 20, 79, 80, 120]) {
        const lines = regions(component)[0].render(width);
        assert.ok(hidden ? lines.length === 1 : lines.length > 2);
        for (const line of lines) {
          assert.equal(visibleWidth(line), width);
          assert.doesNotMatch(stripTerminalSequences(line), /[\r\n]/);
          noBackground(line);
        }
      }
      assert.deepEqual(regions(component)[0].render(0), []);
    }
  } finally { restore(); }
});

test("collapsed previews truncate combining-heavy and surrogate text by display columns", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const cluster = "e" + "\u0301".repeat(12);
    const combining = message([{ type: "thinking", thinking: cluster.repeat(80) }]);
    const collapsed = new AssistantMessageComponent(combining, true);
    collapsed.updateContent(combining, false);
    const collapsedSummary = summaryText(regions(collapsed)[0].render(80)[0]);
    assert.equal(collapsedSummary, cluster.repeat(49) + "…");
    assert.equal(visibleWidth(collapsedSummary), 50);
    const streaming = new AssistantMessageComponent(combining, true);
    streaming.updateContent(combining, true);
    const streamingSummary = summaryText(regions(streaming)[0].render(80)[0]);
    assert.equal(streamingSummary, cluster.repeat(50));
    assert.equal(visibleWidth(streamingSummary), 50);

    const family = "👨‍👩‍👧‍👦";
    const graphemes = family + "e\u0301🇺🇸";
    const boundaryMessage = message([{ type: "thinking", thinking: "a".repeat(47) + family + "z".repeat(10) }]);
    const boundary = new AssistantMessageComponent(boundaryMessage, true);
    boundary.updateContent(boundaryMessage, false);
    assert.equal(summaryText(regions(boundary)[0].render(80)[0]), "a".repeat(47) + family + "…");
    const unicode = message([{ type: "thinking", thinking: "x".repeat(400) + graphemes }]);
    for (const streamingMode of [false, true]) {
      const component = new AssistantMessageComponent(unicode, true);
      component.updateContent(unicode, streamingMode);
      for (const width of [1, 2, 3, 8, 20, 80]) {
        const lines = regions(component)[0].render(width);
        assert.equal(lines.length, 1);
        assert.equal(visibleWidth(lines[0]!), width);
        const text = stripTerminalSequences(lines[0]!);
        assert.doesNotMatch(text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
        if (text.includes("👨")) assert.ok(text.includes(family));
      }
      const summary = summaryText(regions(component)[0].render(80)[0]);
      if (streamingMode) assert.match(summary, /👨‍👩‍👧‍👦e\u0301🇺🇸$/);
      else assert.match(summary, /^x+…$/);
    }
  } finally { restore(); }
});

test("native click-to-collapse, streaming updates and theme invalidation survive", () => {
  let palette = dark;
  const restore = installThinkingPanels(() => palette);
  try {
    const component = new AssistantMessageComponent(message([{ type: "thinking", thinking: "first part" }]), false);
    const before = component.render(80);
    const saved = [...before];
    const next = message([{ type: "thinking", thinking: "first part\nsecond part" }]);
    component.updateContent(next, true);
    assert.deepEqual(before, saved);
    assert.match(render(component).join("\n"), /first part *\n +second part/);
    assert.equal(regions(component)[0].handleMouse(click())?.handled, true);
    assert.equal(summaryText(regions(component)[0].render(80)[0]), "first part second part");
    component.updateContent(message([{ type: "thinking", thinking: "first part\nsecond part\nthird part" }]), true);
    assert.equal(summaryText(regions(component)[0].render(80)[0]), "first part second part third part");
    regions(component)[0].handleMouse(click());
    assert.equal(render(regions(component)[0]).length, 5);
    palette = light;
    component.invalidate();
    assert.ok(regions(component)[0].render(80)[0]!.includes(light.getFgAnsi("thinkingText")));
    assert.deepEqual(before, saved);
    component.updateContent(next, false);
    component.setHideThinkingBlock(true);
    assert.equal(summaryText(regions(component)[0].render(80)[0]), "first part second part");
    palette = dark;
    component.invalidate();
    assert.ok(regions(component)[0].render(80)[0]!.includes(dark.getFgAnsi("thinkingText")));
    component.setHideThinkingBlock(false);
    assert.match(render(component).join("\n"), /second part/);
  } finally { restore(); }
});

test("thinking runs keep order around normal answers in both views", () => {
  const source = message([
    { type: "thinking", thinking: "first" }, { type: "thinking", thinking: "adjacent" },
    { type: "text", text: "middle answer" }, { type: "thinking", thinking: "second run" },
    { type: "text", text: "final answer" },
  ]);
  const restore = installThinkingPanels(() => dark);
  try {
    const component = new AssistantMessageComponent(source, false);
    assert.equal(regions(component).length, 2);
    assert.match(render(component).join("\n"), /first[\s\S]*adjacent[\s\S]*middle answer[\s\S]*second run[\s\S]*final answer/);
    component.setHideThinkingBlock(true);
    assert.deepEqual(regions(component).map((region) => summaryText(render(region)[0])), ["first adjacent", "second run"]);
    assert.doesNotMatch(render(component).join("\n"), /for \d+s/);
  } finally { restore(); }
});

test("collapsed live reasoning shows the newest text and stays collapsed on updates", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const source = message([{ type: "thinking", thinking: "live reasoning" }]);
    const component = new AssistantMessageComponent(source, true);
    component.updateContent(source, true);
    const next = message([{ type: "thinking", thinking: "live reasoning\r\n\nsecond\u2028third\u2029line" }]);
    component.updateContent(next, true);
    assert.equal(summaryText(render(regions(component)[0])[0]), "live reasoning second third line");
    const long = message([{ type: "thinking", thinking: "start " + "x".repeat(70) + "\nnewest 界🙂e\u0301" }]);
    component.updateContent(long, true);
    const preview = render(regions(component)[0]);
    assert.equal(preview.length, 1);
    assert.match(summaryText(preview[0]), /newest 界🙂e\u0301$/);
    assert.doesNotMatch(preview[0], /start|[\r\n\u2028\u2029]/);
    for (const width of [1, 2, 3, 8, 20, 79, 120]) {
      const lines = regions(component)[0].render(width);
      assert.equal(lines.length, 1);
      assert.equal(visibleWidth(lines[0]!), width);
      noBackground(lines[0]);
    }
    regions(component)[0].handleMouse(click());
    assert.ok(regions(component)[0].render(80).length > 2, "click expands live reasoning");
    regions(component)[0].handleMouse(click());
    assert.equal(regions(component)[0].render(80).length, 1);
    component.updateContent(long, false);
    assert.match(summaryText(render(regions(component)[0])[0]), /^start x+…$/);
  } finally { restore(); }
});

test("collapsed live streaming state survives single-argument updates and invalidation", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const first = message([{ type: "thinking", thinking: "live reasoning" }]);
    const long = message([{ type: "thinking", thinking: "start " + "x".repeat(70) + "\nnewest 界🙂e\u0301" }]);
    const component = new AssistantMessageComponent(first, true);
    component.updateContent(long, true);
    component.invalidate();
    assert.match(summaryText(render(regions(component)[0])[0]), /newest 界🙂e\u0301$/);
    component.updateContent(long);
    assert.match(summaryText(render(regions(component)[0])[0]), /newest 界🙂e\u0301$/);
    component.setHideThinkingBlock(true);
    assert.match(summaryText(render(regions(component)[0])[0]), /newest 界🙂e\u0301$/);
    component.updateContent(first, false);
    assert.equal(summaryText(render(regions(component)[0])[0]), "live reasoning");
  } finally { restore(); }
});

test("terminal palettes also leave thinking backgrounds transparent", () => {
  const palette = getThemeByName("dark")!;
  const restore = installThinkingPanels(() => palette);
  try {
    const component = new AssistantMessageComponent(message([{ type: "thinking", thinking: "reasoning" }]), false);
    for (const hidden of [false, true]) {
      component.setHideThinkingBlock(hidden);
      const lines = regions(component)[0].render(80);
      assert.equal(lines.length, hidden ? 1 : 3);
      lines.forEach(noBackground);
    }
  } finally { restore(); }
});

test("uninstall restores native rendering and does not alter other assistant messages", () => {
  setThemeInstance(dark);
  const original = AssistantMessageComponent.prototype.updateContent;
  const source = message([{ type: "thinking", thinking: "reasoning" }, { type: "text", text: "answer" }]);
  const native = new AssistantMessageComponent(source, false, getMarkdownTheme(), "Thought", 1).render(80);
  const restore = installThinkingPanels(() => dark);
  try {
    const component = new AssistantMessageComponent(source, false, getMarkdownTheme(), "Thought", 1);
    assert.notDeepEqual(component.render(80), native);
    restore();
    restore();
    assert.equal(AssistantMessageComponent.prototype.updateContent, original);
    component.invalidate();
    assert.deepEqual(component.render(80), native);
  } finally { restore(); initTheme("dark"); }
});

test("collapsed previews slice visible text only after terminal sanitization", () => {
  const restore = installThinkingPanels(() => dark);
  try {
    const sgr = message([{ type: "thinking", thinking: "\x1b[31m".repeat(80) + "IMPORTANT reasoning" }]);
    const styled = new AssistantMessageComponent(sgr, true);
    assert.equal(summaryText(render(regions(styled)[0])[0]), "IMPORTANT reasoning");

    const link = message([{ type: "thinking", thinking: `\x1b]8;;https://${"u".repeat(500)}\x1b\\click\x1b]8;;\x1b\\ ${"detail ".repeat(50)}` }]);
    const linked = new AssistantMessageComponent(link, true);
    const linkedLine = render(regions(linked)[0])[0];
    assert.match(summaryText(linkedLine), /^click detail/);
    assert.doesNotMatch(linkedLine, /https?:|u{20}|\x1b\]/);

    const osc = message([{ type: "thinking", thinking: `\x1b]0;${"title".repeat(200)}\x07visible tail` }]);
    const streamed = new AssistantMessageComponent(osc, true);
    streamed.updateContent(osc, true);
    assert.equal(summaryText(render(regions(streamed)[0])[0]), "visible tail");

    const tail = message([{ type: "thinking", thinking: `${"prefix ".repeat(60)}old \x1b]8;;https://${"x".repeat(100)}\x1b\\newest\x1b]8;;\x1b\\` }]);
    streamed.updateContent(tail, true);
    const tailLine = render(regions(streamed)[0])[0];
    assert.match(summaryText(tailLine), /old newest$/);
    assert.doesNotMatch(tailLine, /https?:|x{20}|\x1b\]/);
  } finally { restore(); }
});
