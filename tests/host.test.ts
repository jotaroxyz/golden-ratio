import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, Editor, HStack, ScrollView, Spacer, TuiMainScreen, VStack, type Component, type TUI } from "@earendil-works/pi-tui";
import { dockEditorEntry, dockHost, dockSlots, watchDockRender } from "../host.ts";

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
