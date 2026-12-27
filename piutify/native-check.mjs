import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

assert(process.argv[2], "usage: node piutify/native-check.mjs <pi-package-directory> [agent-directory]");
const hostRoot = resolve(process.argv[2]);
const bundle = dirname(dirname(fileURLToPath(import.meta.url)));
const requireHost = createRequire(join(hostRoot, "package.json"));
const load = (path) => import(pathToFileURL(path).href);
const scratch = await mkdtemp(join(tmpdir(), "piutify-native-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = scratch;
const cleanups = [];
let cases = 0;
let imageFrames = 0;
let markerFrames = 0;
let referenceChecks = 0;

try {
  const [native, agent, themes, keys, viewport, loader, jitiModule] = await Promise.all([
    load(requireHost.resolve("@earendil-works/pi-tui")),
    load(join(hostRoot, "dist/index.js")),
    load(join(hostRoot, "dist/modes/interactive/theme/theme.js")),
    load(join(hostRoot, "dist/core/keybindings.js")),
    load(join(hostRoot, "dist/modes/interactive/chat-viewport.js")),
    load(join(hostRoot, "dist/core/extensions/loader.js")),
    load(requireHost.resolve("jiti")),
  ]);
  const { Container, CURSOR_MARKER, HStack, Image, MouseRegion, Spacer, Text, TuiAltScreen, TuiMainScreen,
    getCapabilities, getCellDimensions, setCapabilities, setCellDimensions, stripTerminalSequences, visibleWidth } = native;
  const images = await load(join(dirname(requireHost.resolve("@earendil-works/pi-tui")), "terminal-image.js"));
  const jiti = jitiModule.createJiti(import.meta.url, {
    moduleCache: false,
    alias: {
      "@earendil-works/pi-tui": requireHost.resolve("@earendil-works/pi-tui"),
      "@earendil-works/pi-coding-agent": join(hostRoot, "dist/index.js"),
    },
  });
  const { installCompactDock } = await jiti.import(join(bundle, "piutify/dock.ts"));
  const { PiutifyEditor } = await jiti.import(join(bundle, "piutify/editor.ts"));
  const { installUserPrompts } = await jiti.import(join(bundle, "piutify/user.ts"));
  const { installThinkingPanels } = await jiti.import(join(bundle, "piutify/thinking.ts"));
  agent.initTheme("system");
  const keybindings = keys.KeybindingsManager.create(scratch);
  const theme = () => themes.getThemeByName("system");
  const renderDescriptor = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const mountDescriptor = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");

  class TerminalProbe {
    columns = 180;
    rows = 24;
    writes = [];
    start(input, resize) { this.input = input; this.onResize = resize; }
    stop() {}
    write(text) { this.writes.push(text); this.outputTrace?.write(text); }
    moveBy() {}
    hideCursor() {}
    showCursor() {}
    clearLine() {}
    clearFromCursor() {}
    clearScreen() {}
    resize(width, height = this.rows) {
      this.columns = width; this.rows = height;
      this.outputTrace?.resize(width, height);
      this.onResize?.();
    }
    click(x, y) {
      this.input(`\x1b[<0;${x + 1};${y + 1}M`);
      this.input(`\x1b[<0;${x + 1};${y + 1}m`);
    }
  }
  class MeasuredText extends Text {
    render(width) {
      this.width = width;
      return Object.freeze(super.render(width));
    }
  }
  const boxes = (box) => [box, ...box.children.flatMap(boxes)];
  const findBox = (tui, component) => boxes(tui.currentLayout.root).find((box) => box.component === component);
  const marker = (lines) => {
    const row = lines.findIndex((line) => line.includes(CURSOR_MARKER));
    assert(row >= 0, "native cursor marker survives composition");
    return { row, col: visibleWidth(lines[row].split(CURSOR_MARKER)[0]) };
  };
  const assertGeometry = (width, enabled, left, content) => {
    const side = enabled && width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;
    assert.equal(left, 0, "main pane starts at the left edge");
    assert.equal(content, width - side, "main pane fills the terminal minus the sidebar");
    return side;
  };
  function fixture(mode, existing) {
    const terminal = new TerminalProbe();
    const tui = mode === "fullscreen" ? new TuiAltScreen(terminal, true, undefined, { copyOnSelect: false }) : new TuiMainScreen(terminal, true);
    let state = existing;
    if (!state) {
      const children = Array.from({ length: 7 }, () => new Container());
      const hits = [];
      const target = (label) => (event) => { hits.push({ label, ...event }); return { handled: true }; };
      const text = new MeasuredText(Array.from({ length: 50 }, (_, index) => `TRANSCRIPT ${index} 界`).join("\n"), 0, 0);
      children[0].addChild(new MouseRegion(text, target("transcript")));
      children[3].addChild(new Spacer(1));
      children[3].addChild(new MouseRegion(new Text("WIDGET", 0, 0), target("widget")));
      const editor = new PiutifyEditor(tui, themes.getEditorTheme(), keybindings, theme);
      editor.setText("abcdef");
      children[4].addChild(editor);
      children[6].addChild(new Text("FOOTER", 0, 0));
      const side = new MouseRegion(new Text("SIDEBAR", 0, 0), target("sidebar"));
      const layout = viewport.createChatViewport({ document: children[0], pendingMessages: children[1], status: children[2],
        widgetsAbove: children[3], editor: children[4], widgetsBelow: children[5], footer: children[6], scrollbar: "hidden" });
      state = { children, editor, text, side, hits, layout };
    }
    for (const child of state.children) tui.addChild(child);
    if (mode === "fullscreen") tui.setLayoutRoot(state.layout.root);
    tui.setFocus(state.editor);
    tui.start();
    const stop = () => tui.stop({ preserveScreen: true });
    cleanups.push(stop);
    return { ...state, tui, terminal, stop };
  }

  for (const mode of ["regular", "fullscreen"]) {
    for (const withSidebar of [false, true]) {
      const f = fixture(mode);
      const aboveRender = Object.getOwnPropertyDescriptor(f.children[3], "render");
      const aboveMouse = Object.getOwnPropertyDescriptor(f.children[3], "handleMouse");
      let enabled = false;
      const restore = installCompactDock(f.tui, withSidebar ? { component: f.side, enabled: () => enabled } : undefined);
      cleanups.push(restore);
      const unrelated = fixture(mode);
      unrelated.terminal.resize(200);
      if (mode === "fullscreen") assert.equal(unrelated.tui.layoutRoot, unrelated.layout.root, "mount hooks are scoped to the native editor container");
      else {
        unrelated.tui.render(200);
        assert.equal(unrelated.text.width, 200, "render hooks leave other editors untouched");
      }
      unrelated.stop();
      for (const visible of withSidebar ? [false, true, false] : [false]) {
        enabled = visible;
        for (const width of [180, 99, 100, 120, 121, 148, 149, 177, 241, 80]) {
          f.terminal.resize(width, width % 2 ? 18 : 24);
          if (mode === "fullscreen") {
            f.tui.renderNow();
            const main = findBox(f.tui, f.layout.root);
            assert(main && (withSidebar ? f.tui.layoutRoot instanceof HStack : f.tui.layoutRoot === f.layout.root));
            const side = assertGeometry(width, enabled, main.rect.x, main.rect.width);
            assert.equal(findBox(f.tui, f.children[4]).rect.x, main.rect.x, "editor and transcript share their left edge");
            assert.equal(findBox(f.tui, f.children[4]).rect.width, main.rect.width);
            assert.equal(findBox(f.tui, f.layout.transcript).rect.x, main.rect.x);
            assert.equal(f.tui.currentLayout.primaryScrollView, f.layout.transcript, "native scrolling identity survives");
            assert.equal(findBox(f.tui, f.side)?.rect.width ?? 0, side);
            if (side) assert.equal(findBox(f.tui, f.side).rect.x, width - side);
            const cursor = marker(f.tui.currentLayout.lines);
            assert.equal(cursor.col, 8, "cursor stays left-aligned");
          } else {
            const lines = f.tui.render(width);
            const left = marker(lines).col - 8;
            const side = assertGeometry(width, enabled, left, f.text.width);
            assert.equal(stripTerminalSequences(lines.find((line) => line.includes("TRANSCRIPT"))).indexOf("TRANSCRIPT"), left);
            if (side) {
              const line = stripTerminalSequences(lines.find((line) => line.includes("SIDEBAR")));
              assert.equal(visibleWidth(line.slice(0, line.indexOf("SIDEBAR"))), width - side);
            }
            const nativeLines = Object.freeze(Container.prototype.render.call(f.tui, f.text.width));
            const original = [...nativeLines];
            const composed = f.tui.render(width);
            assert.deepEqual(nativeLines, original, "composition preserves cached native output");
            assert.equal(f.tui.render(width), composed, "unchanged regular composition keeps array identity");
            assert.equal(marker(composed).col, left + 8);
            f.tui.renderNow();
          }
          assert.deepEqual(f.tui.children, f.children, "native containers retain identity");
          cases++;
        }
      }
      enabled = withSidebar;
      f.terminal.resize(200);
      f.tui.renderNow();
      if (mode === "fullscreen") {
        const main = findBox(f.tui, f.layout.root).rect;
        const input = findBox(f.tui, f.children[4]).rect;
        f.terminal.click(main.x + 4, input.y);
        assert.equal(f.editor.getCursor().col, 2, "native editor receives local click coordinates");
        f.tui.renderNow();
        assert.deepEqual(marker(f.tui.currentLayout.lines), { row: input.y, col: main.x + 4 });
        assert(f.terminal.writes.at(-1).includes(`\x1b[${input.y + 1};${main.x + 5}H`), "hardware cursor follows the left-aligned input");
        const widget = findBox(f.tui, f.children[3]).rect;
        f.terminal.click(main.x + 1, widget.y);
        assert(f.hits.some((event) => event.label === "widget" && event.type === "click" && event.x === 1 && event.y === 0));
        f.terminal.click(main.x + 3, 0);
        assert(f.hits.some((event) => event.label === "transcript" && event.type === "click" && event.x === 3 && event.width === main.width));
        if (withSidebar) {
          f.terminal.click(174, 0);
          assert(f.hits.some((event) => event.label === "sidebar" && event.type === "click" && event.x === 2 && event.width === 28));
        }
        f.tui.renderNow();
        f.layout.transcript.scrollBy(-3);
        f.tui.renderNow();
        const scrollTop = f.layout.transcript.scrollTop;
        const remounted = fixture("fullscreen", f);
        remounted.terminal.resize(200);
        remounted.tui.renderNow();
        assert.equal(remounted.tui.currentLayout.primaryScrollView, f.layout.transcript);
        assert.equal(f.layout.transcript.scrollTop, scrollTop, "remount retains scroll position");
        assertGeometry(200, enabled, findBox(remounted.tui, f.layout.root).rect.x, findBox(remounted.tui, f.layout.root).rect.width);
        const regular = fixture("regular", f);
        regular.terminal.resize(200);
        assert.equal(marker(regular.tui.render(200)).col, main.x + 4, "renderer changes keep left alignment and editor state");
        restore();
        assert.equal(remounted.tui.layoutRoot, f.layout.root, "cleanup restores every remounted native root");
        regular.stop();
        remounted.stop();
      }
      restore();
      restore();
      if (mode === "fullscreen") assert.equal(f.tui.layoutRoot, f.layout.root);
      assert.equal(f.children[3].render, Container.prototype.render);
      assert.deepEqual(Object.getOwnPropertyDescriptor(f.children[3], "render"), aboveRender);
      assert.deepEqual(Object.getOwnPropertyDescriptor(f.children[3], "handleMouse"), aboveMouse);
      const dock = f.layout.root[Symbol.for("@earendil-works/pi-tui/layout-node")]().entries[1].component;
      assert.equal(dock[Symbol.for("@earendil-works/pi-tui/layout-node")]().entries[3].minSize, 3);
      f.stop();
      assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
      assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
    }
  }

  const gaps = (line) => {
    const plain = stripTerminalSequences(line);
    const text = plain.trim();
    const start = plain.indexOf(text);
    return { text, left: visibleWidth(plain.slice(0, start)), right: visibleWidth(plain.slice(start + visibleWidth(text))) };
  };
  const branch = [{ type: "message", id: "m1", message: { role: "user" } }];
  const disposeUser = installUserPrompts(theme, () => branch);
  try {
    for (const width of [41, 80, 81, 101]) {
      const line = new agent.UserMessageComponent("hello centered prompt", themes.getMarkdownTheme(), 1, [], "m1").render(width)[0];
      const g = gaps(line);
      assert(g.text.includes("1> hello centered prompt"), "sent user prompt keeps its numbered content");
      assert.equal(g.left, Math.floor((width - visibleWidth(g.text)) / 2), "sent user prompt is centered in the available width");
      assert(Math.abs(g.left - g.right) <= 1 && g.left > 0, "sent user prompt has balanced margins");
    }
  } finally { disposeUser(); }
  const disposeThinking = installThinkingPanels(theme);
  try {
    const message = { role: "assistant", content: [{ type: "thinking", thinking: "short thought" }, { type: "text", text: "answer" }], stopReason: "stop" };
    for (const width of [81, 80, 121]) {
      const lines = new agent.AssistantMessageComponent(message, false).render(width).map(stripTerminalSequences);
      const body = lines.find((line) => line.includes("short thought"));
      assert(body, "expanded thinking body renders");
      const g = gaps(body);
      const panelWidth = Math.max(1, Math.floor(width * 0.65));
      const margin = Math.floor((width - panelWidth) / 2);
      assert.equal(g.left, margin + Math.floor((panelWidth - visibleWidth(g.text)) / 2), "expanded thinking body is centered in its centered panel");
      assert(visibleWidth(body) === width && g.right >= g.left, "expanded thinking body spans the full width");
      const header = lines.find((line) => line.includes("Thinking"));
      assert(header && visibleWidth(header) === width, "expanded thinking header spans the available width");
    }
    const collapsed = new agent.AssistantMessageComponent(message, true);
    for (const width of [81, 80]) {
      const line = collapsed.render(width).map(stripTerminalSequences).find((item) => item.includes("short thought"));
      assert(line, "collapsed thinking preview renders");
      assert.equal(visibleWidth(line.slice(0, line.indexOf("short thought"))), Math.floor((width - "short thought".length) / 2), "collapsed thinking preview is centered");
      assert.equal(visibleWidth(line), width, "collapsed thinking preview spans the available width");
    }
    const output = new agent.AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "plain model output" }], stopReason: "stop" }, false)
      .render(80).map(stripTerminalSequences).find((line) => line.includes("plain model output"));
    assert(output && gaps(output).left === 1, "model output stays left-aligned");
  } finally { disposeThinking(); }

  // native images and unrelated control sequences survive dock composition.
  function pngFixture(rows = 6) {
    const crc32 = (bytes) => {
      let crc = 0xffffffff;
      for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const header = Buffer.alloc(4);
      const crc = Buffer.alloc(4);
      header.writeUInt32BE(data.length);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([header, body, crc]);
    };
    const height = rows * 16;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(32, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const pixels = Buffer.alloc((32 * 4 + 1) * height);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < 32; col++) pixels.set([48, 96, 128, 255], row * 129 + 1 + col * 4);
    }
    const compressed = deflateSync(pixels);
    assert.deepEqual(inflateSync(compressed), pixels);
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", compressed), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  }
  const png = pngFixture();
  function trace(stream) {
    let row = 0;
    const events = [];
    const tokens = /\x1b_G[^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\|\x1b[@-_]|[^\x1b\r\n]+|[\r\n]/g;
    for (const match of stream.matchAll(tokens)) {
      const token = match[0];
      if (token.startsWith("\x1b_G")) {
        const body = token.slice(3, -2);
        const split = body.indexOf(";");
        const controls = split < 0 ? body : body.slice(0, split);
        events.push({ type: "image", row, params: Object.fromEntries(controls.split(",").map((part) => part.split("="))), index: match.index });
      } else if (token.startsWith("\x1b[")) {
        const params = token.slice(2, -1).split(";").map(Number);
        const count = params[0] || 1;
        if (token.at(-1) === "B") row += count;
        if (token.at(-1) === "A") row -= count;
      } else if (token === "\n") row++;
    }
    return events;
  }
  function frame(f, image = true) {
    const before = f.terminal.writes.length;
    f.tui.renderNow();
    if (image) imageFrames++; else markerFrames++;
    const stream = f.terminal.writes.slice(before).join("");
    assert(!/\x1b\]133;[ABC](?:\x07|\x1b\\)/.test(stream), "OSC 133 zones never reach real terminal writes");
    return { stream, events: trace(stream) };
  }
  const drawing = (events) => events.filter((event) => event.type === "image" && ["T", "p"].includes(event.params.a));
  const capabilities = getCapabilities();
  const cellDimensions = getCellDimensions();
  try {
    setCapabilities({ ...capabilities, images: "kitty" });
    setCellDimensions({ widthPx: 8, heightPx: 16 });
    for (const mode of ["regular", "fullscreen"]) {
      for (const width of [120, 200]) {
        for (const withSidebar of [false, true]) {
          const f = fixture(mode);
          f.terminal.resize(width);
          f.children[0].clear();
          const image = new Image(png, "image/png", { fallbackColor: (text) => text }, { maxWidthCells: 4, maxHeightCells: 6 });
          const snapshots = new Map();
          const freeze = (component) => {
            const render = component.render;
            component.render = function (renderWidth) {
              const lines = Object.freeze(render.call(this, renderWidth));
              if (!snapshots.has(lines)) snapshots.set(lines, [...lines]);
              return lines;
            };
          };
          freeze(image);
          f.children[0].addChild(image);
          f.children[0].addChild(new Text("TAIL", 0, 0));
          freeze(f.children[0]);
          const restore = installCompactDock(f.tui, { component: f.side, enabled: () => withSidebar });
          cleanups.push(restore);
          const sideWidth = withSidebar && width >= 100 ? Math.min(28, Math.floor(width / 4)) : 0;
          const source = image.render(width - sideWidth);
          assert.equal(source.length, 6);
          assert.deepEqual(images.getKittyImageMetadata(source[0]), { imageId: image.getImageId(), columns: 4, rows: 6, widthPx: 32, heightPx: 96 });
          f.tui.resetRenderState();
          if (mode === "fullscreen") f.layout.transcript.scrollTo(0, { disableFollow: true });
          const first = frame(f);
          const draws = drawing(first.events);
          assert.equal(draws.length, 1, "one native image upload or placement");
          const draw = draws[0];
          assert.equal(Number(draw.params.i), image.getImageId());
          assert.equal(Number(draw.params.c), 4);
          assert.equal(Number(draw.params.r), 6);
          const unchanged = frame(f);
          assert.equal(drawing(unchanged.events).length, 0, "unchanged frames do not retransmit images");
          for (const [lines, snapshot] of snapshots) assert.deepEqual(lines, snapshot, "frozen source arrays remain intact");
          restore();
          f.stop();
        }
      }
    }
    for (const mode of ["regular", "fullscreen"]) {
      for (const width of [120, 200]) {
        for (const enabled of [false, true]) {
          const f = fixture(mode);
          f.terminal.resize(width);
          f.children[0].clear();
          const zones = ["\x1b]133;A\x07", "\x1b]133;B\x1b\\", "\x1b]133;A\x07\x1b]133;B\x1b\\\x1b]133;C\x07"];
          const other = "\x1b]777;preserve\x07";
          const source = Object.freeze([...zones.map((zone, row) => `${zone}ZONE ${row}`), `${other}OTHER`]);
          f.children[0].addChild({ render: () => source, invalidate() {} });
          const restore = installCompactDock(f.tui, { component: f.side, enabled: () => enabled });
          cleanups.push(restore);
          if (mode === "regular") {
            const lines = f.tui.render(width);
            for (const zone of zones) assert(lines.some((line) => line.startsWith(zone)), "the original complete zone prefix stays at byte zero");
          } else f.layout.transcript.scrollTo(0, { disableFollow: true });
          f.tui.resetRenderState();
          const output = frame(f, false);
          assert(output.stream.includes(other), "unrelated OSC sequences survive composition");
          frame(f, false);
          restore(); f.stop();
        }
      }
    }
  } finally { setCapabilities(capabilities); setCellDimensions(cellDimensions); }

  // malformed layouts fail before mutating prototypes or component descriptors.
  for (const mode of ["regular", "fullscreen"]) {
    const f = fixture(mode);
    Object.defineProperty(f.children[3], "render", { configurable: true, value: null });
    assert.throws(() => installCompactDock(f.tui), /unsupported native input dock layout/);
    assert.equal(f.children[3].render, null, "failed installation leaves the component untouched");
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
    Reflect.deleteProperty(f.children[3], "render");
    f.stop();
  }
  // overlapping owners share prototype hooks, and the first cleanup keeps hooks for the remaining owner.
  for (const render of [false, true]) {
    const firstFixture = fixture("fullscreen");
    const secondFixture = fixture("fullscreen");
    const restoreFirst = installCompactDock(firstFixture.tui, { component: firstFixture.side, enabled: () => true });
    const restoreSecond = installCompactDock(secondFixture.tui, { component: secondFixture.side, enabled: () => true });
    if (render) { firstFixture.tui.renderNow(); secondFixture.tui.renderNow(); }
    assert.notDeepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
    assert.notDeepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
    restoreFirst(); restoreFirst();
    assert.notDeepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor, "remaining owner keeps renderer hooks");
    assert.notDeepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor, "remaining owner keeps mount hooks");
    restoreSecond();
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
    firstFixture.stop(); secondFixture.stop();
    referenceChecks++;
  }
  // cleanup preserves newer owners on component and layout-root methods.
  {
    const f = fixture("fullscreen");
    const restore = installCompactDock(f.tui, { component: f.side, enabled: () => true });
    const newerMount = () => {};
    const newerMouse = () => undefined;
    Object.defineProperty(f.tui, "setLayoutRoot", { configurable: true, writable: true, value: newerMount });
    Object.defineProperty(f.children[3], "handleMouse", { configurable: true, writable: true, value: newerMouse });
    restore(); restore();
    assert.equal(f.tui.setLayoutRoot, newerMount, "cleanup preserves a newer mount owner");
    assert.equal(f.children[3].handleMouse, newerMouse, "cleanup preserves a newer component method");
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
    Reflect.deleteProperty(f.tui, "setLayoutRoot");
    Reflect.deleteProperty(f.children[3], "handleMouse");
    f.stop();
    referenceChecks++;
  }

  // use the host loader and lifecycle with isolated storage; no model registry or provider is started.
  await mkdir(join(scratch, "golden-ratio"), { recursive: true });
  await writeFile(join(scratch, "golden-ratio/config.json"), JSON.stringify({ piutify: { palette: "light", baseTheme: "dark", colorway: "ember-dark" } }));
  const events = agent.createEventBus();
  const loaded = await loader.loadExtensions([join(bundle, "piutify/index.ts")], bundle, events);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  loaded.runtime.getThinkingLevel = () => "medium";
  const extension = loaded.extensions[0];
  const f = fixture("fullscreen");
  let factory;
  let footer;
  let stale = false;
  let activeTheme = theme();
  const branchListeners = new Set();
  const exitListeners = process.listenerCount("exit");
  const prototypes = [
    [agent.AssistantMessageComponent.prototype, "updateContent"],
    [agent.UserMessageComponent.prototype, "rebuild"],
    [agent.ToolExecutionComponent.prototype, "updateDisplay"],
  ].map(([prototype, key]) => [prototype, key, Object.getOwnPropertyDescriptor(prototype, key)]);
  const ctx = {
    mode: "tui", cwd: scratch, hasUI: true,
    sessionManager: agent.SessionManager.inMemory(scratch),
    isIdle: () => true, getContextUsage: () => undefined,
    ui: {
      get theme() { assert(!stale, "disposed components do not access stale context"); return activeTheme; },
      setTheme() { assert.fail("piutify must leave theme selection to pi"); },
      notify(message) { assert.fail(message); },
      getEditorComponent: () => factory,
      setEditorComponent(next) {
        factory = next;
        f.children[4].clear();
        if (next) {
          f.editor = next(f.tui, themes.getEditorTheme(), keybindings);
          f.editor.setText("abcdef");
          f.children[4].addChild(f.editor);
          f.tui.setFocus(f.editor);
        }
      },
      setHeader(next) { next(f.tui, activeTheme); },
      setFooter(next) {
        footer = next(f.tui, activeTheme, {
          onBranchChange(listener) { branchListeners.add(listener); return () => branchListeners.delete(listener); },
          getExtensionStatuses: () => new Map(), getGitBranch: () => undefined,
        });
        f.children[6].clear();
        f.children[6].addChild(footer);
      },
      setWorkingVisible() {}, setHiddenThinkingLabel() {},
    },
  };
  const emit = async (name, event = {}) => { for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx); };
  cleanups.push(() => loaded.runtime.invalidate());
  cleanups.push(() => emit("session_shutdown"));
  f.tui.setShowHardwareCursor(false);
  const writesBefore = f.terminal.writes.length;
  await emit("session_start", { reason: "startup" });
  const settings = [];
  events.emit("golden-ratio:settings", settings);
  assert.deepEqual(settings.map(({ id }) => id), ["piutify.sidebar", "piutify.center", "piutify.width", "piutify.projects", "piutify.prompt", "piutify.previews"]);
  assert.equal(process.listenerCount("exit"), exitListeners + 1);
  assert.equal(f.tui.getShowHardwareCursor(), true);
  f.tui.renderNow();
  assertGeometry(180, false, findBox(f.tui, f.layout.root).rect.x, findBox(f.tui, f.layout.root).rect.width);
  await settings.find(({ id }) => id === "piutify.sidebar").run("on", ctx);
  for (const width of [200, 99, 180]) {
    f.terminal.resize(width);
    f.tui.renderNow();
    assertGeometry(width, true, findBox(f.tui, f.layout.root).rect.x, findBox(f.tui, f.layout.root).rect.width);
    assert.equal(footer.render(120).length, width >= 100 ? 0 : 1, "footer follows sidebar auto-hide");
  }
  activeTheme = themes.getThemeByName("light");
  f.tui.invalidate();
  f.tui.renderNow();
  assert(f.editor.render(120).join("").includes(activeTheme.fg("success", "> ")), "retained editor uses the active semantic theme");
  const outgoingEditor = f.editor;
  await emit("session_shutdown", { reason: "reload" });
  stale = true;
  assert.deepEqual(footer.render(120), []);
  assert.doesNotThrow(() => outgoingEditor.render(120));
  assert.equal(f.tui.layoutRoot, f.layout.root);
  assert.equal(f.tui.getShowHardwareCursor(), false);
  assert.equal(branchListeners.size, 0);
  assert.equal(process.listenerCount("exit"), exitListeners);
  assert(f.terminal.writes.slice(writesBefore).join("").includes("\x1b[6 q"));
  assert(f.terminal.writes.slice(writesBefore).join("").includes("\x1b[0 q"));
  assert(!/\x1b\](?:10|11|110|111)(?:;|\x07)/.test(f.terminal.writes.slice(writesBefore).join("")), "no terminal canvas queries or writes");
  for (const [prototype, key, descriptor] of prototypes) assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, key), descriptor);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderDescriptor);
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountDescriptor);
  f.stop();
  await emit("session_shutdown");
  loaded.runtime.invalidate();

  const manifest = JSON.parse(await readFile(join(bundle, "package.json"), "utf8"));
  assert.equal(manifest.pi.themes, undefined);
  for (const path of ["canvas.ts", "themes/piutify-dark.json", "themes/piutify-light.json"]) {
    await assert.rejects(access(join(bundle, "piutify", path)), { code: "ENOENT" });
  }
  if (process.argv[3]) {
    const agentDir = resolve(process.argv[3]);
    assert.equal(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")).theme, "system");
    const config = JSON.parse(await readFile(join(agentDir, "golden-ratio/config.json"), "utf8"));
    for (const key of ["palette", "baseTheme", "colorway", "colorwayBase"]) assert.equal(config.piutify?.[key], undefined);
    for (const name of ["piutify-dark", "piutify-light"]) await assert.rejects(access(join(agentDir, "themes", `${name}.json`)), { code: "ENOENT" });
  }
  console.log(`PASS: ${cases} responsive native frames; ${imageFrames} native image frames; ${referenceChecks} ownership probes; ${markerFrames} OSC-prefix frames; image, sidebar, cursor, theme, absence and cleanup checks${process.argv[3] ? "; saved system theme" : ""}.`);
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(scratch, { recursive: true, force: true });
}
