import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, CustomEditor, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
  Container, Editor, HStack, ScrollView, Spacer, TuiAltScreen, TuiMainScreen, VStack,
  type Component, type StackEntry, type TUI,
} from "@earendil-works/pi-tui";
import {
  bindLayoutEntryBasis, compressLayoutEntry, dockEditorEntry, dockHost, dockSlots,
  patchAssistantUpdateContent, patchComponentMethods, patchEditorHistory,
  watchDockMount, watchDockRender, type ComponentMethodPatch, type EditorHistoryPatch,
} from "../host.ts";

function editorComponent(): Component {
  return {
    render: () => ["editor"],
    invalidate() {},
    handleInput() {},
    getText: () => "",
    setText(_text: string) {},
  } as Component;
}

function fakeTui(children: Component[], mode: "regular" | "fullscreen" = "fullscreen"): TUI {
  return { children, mode } as unknown as TUI;
}

function mainScreen(children: Component[], mode: "regular" | "fullscreen" = "fullscreen"): TuiMainScreen {
  return Object.assign(Object.create(TuiMainScreen.prototype) as TuiMainScreen, { children, mode });
}

test("host discovery uses structural identity instead of fixed child indices", () => {
  const document = new Container();
  const pending = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  widgetsAbove.addChild(new Spacer(1));
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const widgetsBelow = new Container();
  const footer = new Container();
  const tui = fakeTui([footer, status, editorContainer, document, widgetsAbove, pending, widgetsBelow]);
  const host = dockHost(tui);
  assert.ok(host);
  assert.equal(host.editor, editorContainer);
  assert.equal(host.above, widgetsAbove);

  const transcript = new ScrollView(document, { primary: true });
  const dock = new VStack([
    { component: pending, shrink: 1, minSize: 0 },
    { component: status, shrink: 1, minSize: 0 },
    { component: widgetsAbove, shrink: 1, minSize: 0 },
    { component: editorContainer, shrink: 1, minSize: 3 },
    { component: footer, shrink: 1, minSize: 0 },
  ]);
  const root = new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  const entry = dockEditorEntry(tui, root);
  assert.ok(entry);
  assert.equal(entry.component, editorContainer);
  assert.equal(entry.minSize, 3);
});

test("dockEditorEntry accepts the native viewport without optional widget containers", () => {
  const document = new Container();
  const pending = new Container();
  const status = new Container();
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const footer = new Container();
  const tui = fakeTui([document, pending, status, editorContainer, footer]);
  const transcript = new ScrollView(document, { primary: true });
  const dock = new VStack([
    { component: pending, shrink: 1, minSize: 0 },
    { component: status, shrink: 1, minSize: 0 },
    { component: editorContainer, shrink: 1, minSize: 3 },
    { component: footer, shrink: 1, minSize: 0 },
  ]);
  const root = new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  const host = dockHost(tui);
  assert.ok(host);
  assert.equal(host.editor, editorContainer);
  const entry = dockEditorEntry(tui, root);
  assert.ok(entry);
  assert.equal(entry.component, editorContainer);
  assert.equal(entry.minSize, 3);
});

test("dockEditorEntry rejects incomplete or unrelated roots", () => {
  const document = new Container();
  const pending = new Container();
  const status = new Container();
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const footer = new Container();
  const tui = fakeTui([document, pending, status, editorContainer, footer]);
  const transcript = new ScrollView(document, { primary: true });
  assert.equal(dockEditorEntry(tui, new VStack([transcript, new VStack([editorContainer])])), undefined);
  assert.equal(dockEditorEntry(tui, new VStack([new ScrollView(new Container()), new VStack([
    { component: pending, shrink: 1, minSize: 0 },
    { component: status, shrink: 1, minSize: 0 },
    { component: new Container(), shrink: 1, minSize: 3 },
    { component: footer, shrink: 1, minSize: 0 },
  ])])), undefined);
});

test("render listener failures fall back to the native renderer", () => {
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const filler = () => new Container();
  const tui = mainScreen([filler(), editorContainer, filler(), filler(), filler()], "regular");
  const original = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const unwatch = watchDockRender(editorContainer, () => { throw new Error("broken listener"); });
  try {
    const lines = Reflect.apply(TuiMainScreen.prototype.render, tui, [80]);
    assert.ok(Array.isArray(lines));
  } finally {
    unwatch();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), original);
});

test("render hook locates its listener by editor identity when children are reordered", () => {
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const filler = () => new Container();
  const tui = mainScreen([filler(), editorContainer, filler(), filler(), filler()], "regular");
  const original = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const unwatch = watchDockRender(editorContainer, () => ["marker"]);
  try {
    const lines = Reflect.apply(TuiMainScreen.prototype.render, tui, [80]);
    assert.deepEqual([...lines], ["marker"]);
  } finally {
    unwatch();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), original);
});

test("host discovery anchors to the native Editor over input-like widgets", () => {
  const document = new Container();
  const pending = new Container();
  const status = new Container();
  const widgetsAbove = new Container();
  widgetsAbove.addChild(editorComponent());
  const editorContainer = new Container();
  editorContainer.addChild(new Editor(fakeTui([]), { borderColor: () => "" } as never));
  const widgetsBelow = new Container();
  const footer = new Container();
  const host = dockHost(fakeTui([document, pending, status, widgetsAbove, editorContainer, widgetsBelow, footer]));
  assert.ok(host);
  assert.equal(host.editor, editorContainer);
  assert.equal(host.above, widgetsAbove);
});

test("dockSlots resolves optional widget slots through wrapper roots and reordered children", () => {
  for (const [hasAbove, hasBelow] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    const document = new Container();
    const pending = new Container();
    const status = new Container();
    const widgetsAbove = new Container();
    const editorContainer = new Container();
    editorContainer.addChild(editorComponent());
    const widgetsBelow = new Container();
    const footer = new Container();
    const dock = new VStack([
      { component: pending, shrink: 1, minSize: 0 },
      { component: status, shrink: 1, minSize: 0 },
      ...(hasAbove ? [{ component: widgetsAbove, shrink: 1, minSize: 0 }] : []),
      { component: editorContainer, shrink: 1, minSize: 3 },
      ...(hasBelow ? [{ component: widgetsBelow, shrink: 1, minSize: 0 }] : []),
      { component: footer, shrink: 1, minSize: 0 },
    ]);
    const transcript = new ScrollView(document, { primary: true });
    const root = new VStack([
      { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]);
    const wrapper = new HStack([{ component: root, basis: 0, grow: 1, minSize: 1 }, { component: new Container(), shrink: 0 }]);
    const children = [
      footer,
      ...(hasBelow ? [widgetsBelow] : []),
      editorContainer,
      status,
      ...(hasAbove ? [widgetsAbove] : []),
      document,
      pending,
    ];
    const tui = { children, mode: "fullscreen", layoutRoot: wrapper } as unknown as TUI;
    const slots = dockSlots(tui);
    assert.ok(slots);
    assert.equal(slots.editor, editorContainer);
    assert.equal(slots.document, document);
    assert.equal(slots.pending, pending);
  }
});

test("render listener lookup resolves direct children before scanning the transcript", () => {
  const editorContainer = new Container();
  editorContainer.addChild(editorComponent());
  const transcript = new Container();
  const probe = {
    render: () => [],
    invalidate() {},
    get getText(): string { throw new Error("transcript scanned"); },
  } as unknown as Component;
  transcript.addChild(probe);
  const filler = () => new Container();
  const tui = fakeTui([transcript, filler(), editorContainer, filler(), filler()], "regular") as unknown as TuiMainScreen;
  const original = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const unwatch = watchDockRender(editorContainer, () => ["marker"]);
  try {
    const lines = Reflect.apply(TuiMainScreen.prototype.render, tui, [80]);
    assert.deepEqual([...lines], ["marker"]);
  } finally {
    unwatch();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), original);
});

test("method stacks preserve external wrappers installed between patches", () => {
  const prototype = AssistantMessageComponent.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "updateContent");
  const calls: string[] = [];
  let external: AssistantMessageComponent["updateContent"] | undefined;
  let stopA: (() => void) | undefined;
  let stopB: (() => void) | undefined;
  try {
    stopA = patchAssistantUpdateContent((_component, _message, _streaming, run) => {
      calls.push("A");
      run();
    });
    const afterA = prototype.updateContent;
    external = function (this: AssistantMessageComponent, ...args: Parameters<AssistantMessageComponent["updateContent"]>) {
      calls.push("external");
      return afterA.apply(this, args);
    };
    Object.defineProperty(prototype, "updateContent", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: external,
    });
    stopB = patchAssistantUpdateContent((_component, _message, _streaming, run) => {
      calls.push("B");
      run();
    });
    const component = new AssistantMessageComponent(undefined, true);
    const message = { role: "assistant", content: [], stopReason: "stop", timestamp: 1 } as unknown as Parameters<
      AssistantMessageComponent["updateContent"]
    >[0];
    component.updateContent(message, false);
    assert.deepEqual(calls, ["B", "external", "A"]);
    calls.length = 0;
    stopB();
    stopB = undefined;
    assert.equal(Object.getOwnPropertyDescriptor(prototype, "updateContent")?.value, external);
    component.updateContent(message, false);
    assert.deepEqual(calls, ["external", "A"]);
    calls.length = 0;
    stopA();
    stopA = undefined;
    assert.equal(Object.getOwnPropertyDescriptor(prototype, "updateContent")?.value, external);
    component.updateContent(message, false);
    assert.deepEqual(calls, ["external"]);
  } finally {
    stopB?.();
    stopA?.();
    if (external && Object.getOwnPropertyDescriptor(prototype, "updateContent")?.value === external) {
      if (original) Object.defineProperty(prototype, "updateContent", original);
      else Reflect.deleteProperty(prototype, "updateContent");
    }
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "updateContent"), original);
});

test("assistant update patches expose an explicit streaming boolean for one-argument calls", () => {
  const prototype = AssistantMessageComponent.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "updateContent");
  const component = new AssistantMessageComponent(undefined, true);
  Reflect.set(component, "isStreaming", true);
  let observed: { streaming: unknown; original: unknown } | undefined;
  const stop = patchAssistantUpdateContent((_component, _message, streaming, run) => {
    observed = { streaming, original: run };
    run();
  });
  try {
    const message = { role: "assistant", content: [], stopReason: "stop", timestamp: 1 } as unknown as Parameters<
      AssistantMessageComponent["updateContent"]
    >[0];
    component.updateContent(message);
    assert.ok(observed);
    assert.equal(observed.streaming, true);
    assert.equal(typeof observed.original, "function");
  } finally {
    stop();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "updateContent"), original);
});

test("component method patches compose with external wrappers on instances", () => {
  const target = new Container();
  const originalRender = Object.getOwnPropertyDescriptor(target, "render");
  const originalMouse = Object.getOwnPropertyDescriptor(target, "handleMouse");
  const calls: string[] = [];
  const patch = (label: string): ComponentMethodPatch => ({
    render(original) {
      return function (this: Container, width: number) {
        calls.push(label);
        return original.call(this, width);
      };
    },
    handleMouse(original) {
      return function (this: Container, event: Parameters<Container["handleMouse"]>[0]) {
        calls.push(label);
        return original.call(this, event);
      };
    },
  });
  let stopA: (() => void) | undefined;
  let stopB: (() => void) | undefined;
  let external: Container["render"] | undefined;
  try {
    stopA = patchComponentMethods(target, patch("A"), () => new Error("unsupported"));
    const afterA = target.render;
    external = function (this: Container, width: number) {
      calls.push("external");
      return afterA.call(this, width);
    };
    target.render = external;
    stopB = patchComponentMethods(target, patch("B"), () => new Error("unsupported"));
    target.render(10);
    assert.deepEqual(calls, ["B", "external", "A"]);
    calls.length = 0;
    stopB();
    stopB = undefined;
    assert.equal(target.render, external);
    stopA();
    stopA = undefined;
    assert.equal(target.render, external);
    target.render(10);
    assert.deepEqual(calls, ["external"]);
  } finally {
    stopB?.();
    stopA?.();
  }
  Reflect.deleteProperty(target, "render");
  assert.deepEqual(Object.getOwnPropertyDescriptor(target, "render"), originalRender);
  assert.deepEqual(Object.getOwnPropertyDescriptor(target, "handleMouse"), originalMouse);
});

test("component method patches preserve own non-writable and accessor descriptors", () => {
  const target = new Container();
  const nativeRender = target.render;
  const nativeMouse = target.handleMouse.bind(target);
  Object.defineProperty(target, "render", { configurable: true, enumerable: false, writable: false, value: nativeRender });
  Object.defineProperty(target, "handleMouse", { configurable: true, enumerable: false, get: () => nativeMouse });
  const descriptors = ["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(target, key));
  const stop = patchComponentMethods(target, {
    render: (original) => function (this: Container, width: number) { return original.call(this, width); },
    handleMouse: (original) => function (this: Container, event: Parameters<Container["handleMouse"]>[0]) {
      return original.call(this, event);
    },
  }, () => new Error("unsupported"));
  try {
    assert.notEqual(Object.getOwnPropertyDescriptor(target, "render")?.value, nativeRender);
  } finally {
    stop();
  }
  assert.deepEqual(["render", "handleMouse"].map((key) => Object.getOwnPropertyDescriptor(target, key)), descriptors);
});

test("separate host module copies share method stacks and restore in both teardown orders", async () => {
  const first = await import(new URL("../host.ts?copy=1", import.meta.url).href) as typeof import("../host.ts");
  const second = await import(new URL("../host.ts?copy=2", import.meta.url).href) as typeof import("../host.ts");
  assert.notEqual(first.patchUserMessageRebuild, second.patchUserMessageRebuild);
  const prototype = UserMessageComponent.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "rebuild");
  for (const order of ["older-first", "newer-first"] as const) {
    const calls: string[] = [];
    const stopA = first.patchUserMessageRebuild((_component, run) => { calls.push("A"); run(); });
    const stopB = second.patchUserMessageRebuild((_component, run) => { calls.push("B"); run(); });
    try {
      const component = new UserMessageComponent("hello");
      calls.length = 0;
      (component as unknown as { rebuild(): void }).rebuild();
      assert.deepEqual(calls, ["B", "A"]);
    } finally {
      if (order === "older-first") {
        stopA();
        stopB();
      } else {
        stopB();
        stopA();
      }
    }
    assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "rebuild"), original, `restored ${order}`);
  }
});

test("layout compression and basis bindings restore original descriptors after overlapping claims", () => {
  const component = new VStack([{ component: new Container(), basis: 5, minSize: 4 }]);
  const entry = (component as unknown as { entries: StackEntry[] }).entries[0]!;
  const originalMin = Object.getOwnPropertyDescriptor(entry, "minSize");
  const originalBasis = Object.getOwnPropertyDescriptor(entry, "basis");
  const stopMinA = compressLayoutEntry(entry);
  const stopMinB = compressLayoutEntry(entry);
  assert.ok(stopMinA);
  assert.ok(stopMinB);
  assert.equal(entry.minSize, 1);
  stopMinA();
  assert.equal(entry.minSize, 1);
  stopMinB();
  assert.deepEqual(Object.getOwnPropertyDescriptor(entry, "minSize"), originalMin);

  const stopBasisA = bindLayoutEntryBasis(component, 0, () => 7);
  const stopBasisB = bindLayoutEntryBasis(component, 0, () => 9);
  assert.equal(entry.basis, 9);
  stopBasisA();
  assert.equal(entry.basis, 9);
  stopBasisB();
  assert.equal(entry.basis, 5);
  assert.deepEqual(Object.getOwnPropertyDescriptor(entry, "basis"), originalBasis);

  const absent = new VStack([new Container()]);
  const absentEntry = (absent as unknown as { entries: StackEntry[] }).entries[0]!;
  assert.equal(Object.getOwnPropertyDescriptor(absentEntry, "basis"), undefined);
  const stopAbsent = bindLayoutEntryBasis(absent, 0, () => 3);
  assert.equal(absentEntry.basis, 3);
  stopAbsent();
  assert.equal(Object.getOwnPropertyDescriptor(absentEntry, "basis"), undefined);
});

test("overlapping editor history adapters select one owner and hydrate through native history", () => {
  const prototype = CustomEditor.prototype;
  const originalAdd = Object.getOwnPropertyDescriptor(prototype, "addToHistory");
  const originalHandle = Object.getOwnPropertyDescriptor(prototype, "handleInput");
  const journals = { A: [] as string[], B: [] as string[] };
  const log: string[] = [];
  const makePatch = (label: "A" | "B"): EditorHistoryPatch => ({
    addToHistory(_editor, text, original) {
      log.push(`${label}:add:${text}`);
      original(text);
      journals[label].push(text);
    },
    handleInput(_editor, data, original) {
      log.push(`${label}:input:${data}`);
      original.addToHistory(`seed-${label}`);
    },
  });
  const stopA = patchEditorHistory(makePatch("A"));
  const stopB = patchEditorHistory(makePatch("B"));
  try {
    const editor = { history: [] as string[] } as unknown as CustomEditor;
    const historyOf = (value: CustomEditor): string[] => (value as unknown as { history: string[] }).history;
    Reflect.apply(CustomEditor.prototype.addToHistory, editor, ["direct"]);
    assert.deepEqual(historyOf(editor), ["direct"]);
    assert.deepEqual(log, ["B:add:direct"]);
    assert.deepEqual(journals, { A: [], B: ["direct"] });

    log.length = 0;
    Reflect.apply(CustomEditor.prototype.handleInput, editor, ["submit"]);
    assert.deepEqual(log, ["B:input:submit"]);
    assert.deepEqual(historyOf(editor), ["seed-B", "direct"]);
    assert.deepEqual(journals, { A: [], B: ["direct"] });

    log.length = 0;
    const stopBFirst = stopB();
    assert.equal(stopBFirst, undefined);
    const second = { history: [] as string[] } as unknown as CustomEditor;
    Reflect.apply(CustomEditor.prototype.addToHistory, second, ["after"]);
    assert.deepEqual(historyOf(second), ["after"]);
    assert.deepEqual(journals, { A: ["after"], B: ["direct"] });
  } finally {
    stopB();
    stopA();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "addToHistory"), originalAdd);
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "handleInput"), originalHandle);
});

test("render and mount registries scope cleanup to registrations", () => {
  const renderOriginal = Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render");
  const mountOriginal = Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot");
  const a = new Container();
  const b = new Container();
  const stopRenderA = watchDockRender(a, () => ["first"]);
  const stopRenderB = watchDockRender(b, () => ["b"]);
  let renderCalls = 0;
  let stopRenderA2: (() => void) | undefined;
  const tui = mainScreen([a, new Container(), new Container(), new Container(), new Container()], "regular");
  try {
    stopRenderA();
    stopRenderA2 = watchDockRender(a, () => { renderCalls++; return ["second"]; });
    stopRenderA();
    const lines = Reflect.apply(TuiMainScreen.prototype.render, tui, [80]);
    assert.equal(renderCalls, 1);
    assert.deepEqual([...lines], ["second"]);
    stopRenderA2();
    stopRenderA2();
    assert.doesNotThrow(() => Reflect.apply(TuiMainScreen.prototype.render, tui, [80]));
  } finally {
    stopRenderA2?.();
    stopRenderB();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiMainScreen.prototype, "render"), renderOriginal);

  const alt = Object.assign(Object.create(TuiAltScreen.prototype) as TuiAltScreen, {
    children: [a],
    requestRender() {},
  });
  const replacement = new Container();
  const stopMountA = watchDockMount(a, () => a);
  const stopMountB = watchDockMount(b, () => b);
  let mountCalls = 0;
  let stopMountA2: (() => void) | undefined;
  try {
    stopMountA();
    stopMountA2 = watchDockMount(a, () => { mountCalls++; return replacement; });
    stopMountA();
    Reflect.apply(TuiAltScreen.prototype.setLayoutRoot, alt, [a]);
    assert.equal(mountCalls, 1);
    assert.equal((alt as unknown as { layoutRoot?: Component }).layoutRoot, replacement);
    stopMountA2();
    stopMountA2();
  } finally {
    stopMountA2?.();
    stopMountB();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(TuiAltScreen.prototype, "setLayoutRoot"), mountOriginal);
});

test("watcher installation surfaces prototype mutation failures without leaking listeners", () => {
  const prototype = TuiMainScreen.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "render");
  const inherited = prototype.render;
  assert.equal(original, undefined);
  try {
    Object.defineProperty(prototype, "render", { value: inherited, writable: false, configurable: true });
    assert.throws(() => watchDockRender(new Container(), () => []), /not a writable method/);
  } finally {
    Reflect.deleteProperty(prototype, "render");
  }
  assert.equal(Object.getOwnPropertyDescriptor(prototype, "render"), original);
  const component = new Container();
  const stop = watchDockRender(component, () => ["recovered"]);
  try {
    const tui = mainScreen([component, new Container(), new Container(), new Container(), new Container()], "regular");
    assert.deepEqual([...Reflect.apply(TuiMainScreen.prototype.render, tui, [80])], ["recovered"]);
  } finally {
    stop();
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "render"), original);
});
