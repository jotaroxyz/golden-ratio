import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CustomEditor, initTheme, InteractiveMode } from "@earendil-works/pi-coding-agent";
import { Editor, type TUI } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { getEditorTheme, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { PiutifyEditor } from "../piutify/editor.ts";
import { installHistory } from "./history.ts";

initTheme("dark");

const up = "\x1b[A";
const down = "\x1b[B";

function tui(): TUI {
  return {
    terminal: { rows: 24, write() {} }, requestRender() {},
    getShowHardwareCursor: () => false, setShowHardwareCursor() {},
  } as unknown as TUI;
}

const editors = {
  CustomEditor: () => new CustomEditor(tui(), getEditorTheme(), KeybindingsManager.create()),
  PiutifyEditor: () => new PiutifyEditor(tui(), getEditorTheme(), KeybindingsManager.create(), () => theme),
};

function fixture(t: TestContext, contents?: string) {
  const root = mkdtempSync(join(tmpdir(), "qol-history-test-"));
  const path = join(root, "history.jsonl");
  if (contents !== undefined) writeFileSync(path, contents);
  const errors: unknown[] = [];
  const cleanups: (() => void)[] = [];
  t.after(() => {
    try {
      for (const cleanup of cleanups.reverse()) cleanup();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return {
    path, errors,
    install() {
      const cleanup = installHistory(path, (error) => { errors.push(error); });
      cleanups.push(cleanup);
      return cleanup;
    },
  };
}

function journal(path: string): unknown[] {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line): unknown => JSON.parse(line));
}

function press(input: Editor, key: string): string {
  input.render(80);
  input.handleInput(key);
  return input.getText();
}

for (const [name, create] of Object.entries(editors)) {
  test(`${name}: lazy history preserves native multiline movement and restores the draft`, (t) => {
    const source = '\n"oldest"\n"first line\\nsecond line"\n"newest"\n';
    const f = fixture(t, source);
    const input = create();
    f.install();
    input.render(80);
    Editor.prototype.handleInput.call(input, up);
    assert.equal(input.getText(), "", "history is not seeded before the first CustomEditor handleInput");
    assert.equal(readFileSync(f.path, "utf8"), source);

    const draft = "draft one\ndraft two";
    input.setText(draft);
    assert.equal(press(input, up), draft);
    assert.equal(input.getCursor().line, 0);
    assert.equal(press(input, up), draft);
    const draftCursor = input.getCursor();
    assert.deepEqual(draftCursor, { line: 0, col: 0 });
    assert.equal(press(input, up), "newest");
    assert.equal(press(input, up), "first line\nsecond line");
    assert.deepEqual(input.getCursor(), { line: 0, col: 0 });
    assert.equal(press(input, down), "first line\nsecond line", "Down moves within a multiline history entry first");
    assert.equal(input.getCursor().line, 1);
    assert.equal(press(input, down), "newest");
    assert.equal(press(input, up), "first line\nsecond line");
    assert.equal(press(input, up), "oldest");
    assert.equal(press(input, up), "oldest");
    assert.equal(press(input, down), "first line\nsecond line");
    assert.equal(press(input, down), "newest");
    assert.equal(press(input, down), draft);
    assert.deepEqual(input.getCursor(), draftCursor);
    assert.equal(readFileSync(f.path, "utf8"), source, "hydration and navigation never append records");
    assert.deepEqual(f.errors, []);
  });
}

test("saves immediately, seeds replacement editors, and appends across independent adapter loads", (t) => {
  const f = fixture(t);
  const stopFirst = f.install();
  const first = editors.CustomEditor();
  assert.equal(press(first, up), "");
  assert.equal(existsSync(f.path), false, "a missing journal is not created by hydration");
  first.addToHistory("  first\nprompt \t");
  assert.deepEqual(journal(f.path), ["first\nprompt"], "the append completes before addToHistory returns");
  const firstBytes = readFileSync(f.path, "utf8");

  const replacement = editors.PiutifyEditor();
  assert.equal(press(replacement, up), "first\nprompt");
  assert.equal(readFileSync(f.path, "utf8"), firstBytes, "replacement hydration is read-only");
  replacement.onSubmit = (text) => { replacement.addToHistory(text); };
  replacement.setText("second");
  assert.equal(press(replacement, "\r"), "");
  assert.deepEqual(journal(f.path), ["first\nprompt", "second"]);
  const beforeRestart = readFileSync(f.path, "utf8");
  stopFirst();
  assert.equal(readFileSync(f.path, "utf8"), beforeRestart, "cleanup is not needed to flush submissions");

  const stopSecond = f.install();
  const restarted = editors.CustomEditor();
  assert.equal(press(restarted, up), "second");
  assert.equal(press(restarted, up), "first\nprompt");
  assert.equal(readFileSync(f.path, "utf8"), beforeRestart);
  restarted.addToHistory("third");
  assert.ok(readFileSync(f.path, "utf8").startsWith(beforeRestart), "a new adapter never truncates prior submissions");
  assert.deepEqual(journal(f.path), ["first\nprompt", "second", "third"]);
  stopSecond();

  f.install();
  const reloaded = editors.PiutifyEditor();
  assert.equal(press(reloaded, up), "third");
  assert.equal(press(reloaded, up), "second");
  assert.equal(press(reloaded, up), "first\nprompt");
  assert.deepEqual(journal(f.path), ["first\nprompt", "second", "third"]);
  assert.deepEqual(f.errors, []);
});

test("ignores malformed and non-string records and preserves future appends after a truncated tail", (t) => {
  const source = '\n\n"before"\nnot json\n42\nnull\n{}\n["array"]\nfalse\n""\n"after"\n"truncated';
  const f = fixture(t, source);
  const stop = f.install();
  const input = editors.CustomEditor();
  assert.equal(press(input, up), "after");
  assert.equal(press(input, up), "before");
  assert.equal(press(input, up), "before");
  assert.equal(readFileSync(f.path, "utf8"), source);
  input.addToHistory("future\nentry 界🙂");
  const saved = readFileSync(f.path, "utf8");
  assert.ok(saved.startsWith(source), "recovery preserves the existing journal bytes");
  stop();

  f.install();
  const reloaded = editors.PiutifyEditor();
  assert.equal(press(reloaded, up), "future\nentry 界🙂");
  assert.equal(press(reloaded, up), "after");
  assert.equal(press(reloaded, up), "before");
  assert.equal(press(reloaded, up), "before");
  assert.equal(readFileSync(f.path, "utf8"), saved);
  assert.deepEqual(f.errors, []);
});

test("keeps native duplicate promotion and the 100-entry bound without compacting the journal", (t) => {
  const entries = Array.from({ length: 105 }, (_, index) => `prompt ${index}`);
  const source = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const f = fixture(t, source);
  f.install();
  const input = editors.PiutifyEditor();
  assert.equal(press(input, up), "prompt 104");
  input.setText("");
  input.addToHistory("  prompt 100 \n");
  input.addToHistory("prompt 100");
  input.addToHistory("\n\t  ");
  assert.deepEqual(journal(f.path), [...entries, "prompt 100"], "only consecutive trimmed journal duplicates are suppressed");
  assert.ok(readFileSync(f.path, "utf8").startsWith(source));

  const expected = ["prompt 100", ...entries.slice(5).reverse().filter((entry) => entry !== "prompt 100")];
  for (const entry of expected) assert.equal(press(input, up), entry);
  assert.equal(press(input, up), "prompt 5", "older entries are outside native navigation");
  for (const entry of expected.slice(0, -1).reverse()) assert.equal(press(input, down), entry);
  assert.equal(press(input, down), "");
  assert.deepEqual(journal(f.path), [...entries, "prompt 100"]);
  assert.deepEqual(f.errors, []);
});

test("loads the navigation bound from the tail of a large journal", (t) => {
  const entries = Array.from({ length: 4000 }, (_, index) => `prompt ${index} ${"x".repeat(80)}`);
  const source = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  assert.ok(Buffer.byteLength(source) > 256 * 1024);
  const f = fixture(t, source);
  f.install();
  const input = editors.PiutifyEditor();
  assert.equal(press(input, up), entries[3999]!);
  let last = "";
  for (let index = 0; index < 99; index++) last = press(input, up);
  assert.equal(last, entries[3900]!);
  assert.equal(press(input, up), entries[3900]!, "older journal entries stay outside the bound");
});

test("plain Editor dialogs retain only local history and never read or write the persistent journal", (t) => {
  const source = '"main prompt"\n';
  const f = fixture(t, source);
  f.install();
  const dialog = new Editor(tui(), getEditorTheme());
  assert.equal(press(dialog, up), "");
  dialog.addToHistory("private dialog text");
  assert.equal(press(dialog, up), "private dialog text");
  assert.equal(press(dialog, up), "private dialog text");
  assert.equal(press(dialog, down), "");
  assert.equal(readFileSync(f.path, "utf8"), source);
  assert.equal(press(editors.CustomEditor(), up), "main prompt");
  assert.deepEqual(f.errors, []);
});

test("append failures preserve native history and report once per adapter", (t) => {
  const f = fixture(t);
  for (const [index, create] of Object.values(editors).entries()) {
    const stop = f.install();
    const input = create();
    assert.equal(press(input, up), "");
    mkdirSync(f.path);
    assert.doesNotThrow(() => input.addToHistory("first unsaved"));
    assert.doesNotThrow(() => input.addToHistory("second unsaved"));
    assert.doesNotThrow(() => input.addToHistory("second unsaved"));
    assert.equal(f.errors.length, index + 1);
    assert.ok(f.errors[index] instanceof Error);
    assert.equal(press(input, up), "second unsaved");
    assert.equal(press(input, up), "first unsaved");
    assert.equal(press(input, down), "second unsaved");
    assert.equal(press(input, down), "");
    stop();
    rmSync(f.path, { recursive: true });
  }
});

test("non-ENOENT read failures throw without installing prototype overrides or reporting twice", (t) => {
  const f = fixture(t);
  mkdirSync(f.path);
  const add = Object.getOwnPropertyDescriptor(CustomEditor.prototype, "addToHistory");
  const handle = Object.getOwnPropertyDescriptor(CustomEditor.prototype, "handleInput");
  assert.throws(() => f.install());
  assert.deepEqual(f.errors, [], "the lifecycle handler owns startup error reporting");
  assert.deepEqual(Object.getOwnPropertyDescriptor(CustomEditor.prototype, "addToHistory"), add);
  assert.deepEqual(Object.getOwnPropertyDescriptor(CustomEditor.prototype, "handleInput"), handle);
});

test("host hydration replay and overlapping adapters never journal away from submissions", (t) => {
  const f = fixture(t, '"seed"\n');
  const prototype = InteractiveMode.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries");
  assert.ok(original);
  const replay = ["hydrated one", "hydrated two"];
  const render = function (
    this: { editor: { addToHistory(text: string): void } },
    _entries: unknown,
    options?: { populateHistory?: boolean },
  ) {
    if (options?.populateHistory) for (const text of replay) this.editor.addToHistory(text);
  };
  Object.defineProperty(prototype, "renderSessionEntries", { ...original, value: render });
  let stopFirst: (() => void) | undefined;
  let stopSecond: (() => void) | undefined;
  try {
    stopFirst = f.install();
    stopSecond = f.install();
    const editor = editors.CustomEditor();
    const patchedRender = (prototype as unknown as Record<string, unknown>).renderSessionEntries as (
      this: { editor: CustomEditor },
      entries: unknown[],
      options: { populateHistory: boolean },
    ) => void;
    patchedRender.call({ editor }, [], { populateHistory: true });
    assert.deepEqual(journal(f.path), ["seed"], "host hydration replay must not append to the journal");

    editor.addToHistory("submitted");
    assert.deepEqual(journal(f.path), ["seed", "submitted"], "one submission writes once through overlapping adapters");
    const seeded = editors.PiutifyEditor();
    assert.equal(press(seeded, up), "submitted");
    assert.deepEqual(journal(f.path), ["seed", "submitted"], "adapter seeding is read-only through every wrapper");
  } finally {
    stopSecond?.();
    stopFirst?.();
    Object.defineProperty(prototype, "renderSessionEntries", original);
  }
  assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries"), original);
  assert.deepEqual(f.errors, []);
});

test("overlapping installs keep different journals isolated and assign one owner per editor", (t) => {
  const fA = fixture(t, '"A-old"\n"A-new"\n');
  const fB = fixture(t, '"B-only"\n');
  const stopA = fA.install();
  const aEditor = editors.CustomEditor();
  assert.equal(press(aEditor, up), "A-new");
  assert.equal(press(aEditor, up), "A-old");

  const stopB = fB.install();
  const bEditor = editors.CustomEditor();
  assert.equal(press(bEditor, up), "B-only");
  assert.equal(press(bEditor, up), "B-only", "a new editor navigates only its owning journal");
  assert.equal(press(bEditor, down), "");
  assert.deepEqual(journal(fA.path), ["A-old", "A-new"]);
  assert.deepEqual(journal(fB.path), ["B-only"]);

  bEditor.addToHistory("B-submit");
  aEditor.addToHistory("A-submit");
  assert.deepEqual(journal(fA.path), ["A-old", "A-new", "A-submit"]);
  assert.deepEqual(journal(fB.path), ["B-only", "B-submit"]);

  stopB();
  const survivor = editors.CustomEditor();
  assert.equal(press(survivor, up), "A-submit", "the remaining owner reloads the current journal");
  assert.equal(press(survivor, up), "A-new");
  assert.deepEqual(journal(fA.path), ["A-old", "A-new", "A-submit"]);
  assert.deepEqual(journal(fB.path), ["B-only", "B-submit"]);
  assert.deepEqual(fA.errors, []);
  assert.deepEqual(fB.errors, []);
  stopA();
});

test("two adapters on one journal share writes and the survivor sees submissions after the other stops", (t) => {
  const f = fixture(t, '"a"\n');
  const stopA = f.install();
  const stopB = f.install();
  const editor = editors.CustomEditor();
  editor.addToHistory("b");
  assert.deepEqual(journal(f.path), ["a", "b"]);
  stopB();
  const survivor = editors.CustomEditor();
  assert.equal(press(survivor, up), "b");
  assert.equal(press(survivor, up), "a");
  assert.deepEqual(journal(f.path), ["a", "b"]);
  stopA();
  assert.deepEqual(f.errors, []);
});

test("tracks foreign appends by journal tail and recreates an unlinked journal", (t) => {
  const f = fixture(t, '"a"\n');
  const stop = f.install();
  const input = editors.CustomEditor();
  input.addToHistory("b");
  assert.deepEqual(journal(f.path), ["a", "b"]);

  appendFileSync(f.path, '\n"c"\n');
  input.addToHistory("b");
  assert.deepEqual(journal(f.path), ["a", "b", "c", "b"], "a foreign append makes an earlier prompt non-consecutive");
  input.addToHistory("b");
  assert.deepEqual(journal(f.path), ["a", "b", "c", "b"], "same-process consecutive duplicates stay suppressed");

  rmSync(f.path);
  input.addToHistory("after unlink");
  assert.equal(existsSync(f.path), true, "the next append recreates the journal instead of using an orphaned inode");
  assert.deepEqual(journal(f.path), ["after unlink"]);
  stop();

  f.install();
  const reloaded = editors.PiutifyEditor();
  assert.equal(press(reloaded, up), "after unlink");
  assert.deepEqual(f.errors, []);
});

test("loads the newest 100 entries when every entry exceeds a small tail window", (t) => {
  const entries = Array.from({ length: 105 }, (_, index) => `prompt ${index} ${"x".repeat(4096)}`);
  const source = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  assert.ok(Buffer.byteLength(source) > 400 * 1024);
  const f = fixture(t, source);
  f.install();
  const input = editors.PiutifyEditor();
  assert.equal(press(input, up), entries[104]!);
  let last = "";
  for (let index = 0; index < 99; index++) last = press(input, up);
  assert.equal(last, entries[5]!, "the tail scan must span multiple windows to fill the 100-entry bound");
  assert.equal(press(input, up), entries[5]!, "older entries stay outside the bound");
  assert.deepEqual(f.errors, []);
});

test("loads a newest entry larger than the read chunk and keeps its predecessor", (t) => {
  const older = ["older one", "older two"];
  const huge = `newest ${"x".repeat(300 * 1024)} TAIL`;
  const source = [...older, huge].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const f = fixture(t, source);
  const stop = f.install();
  const input = editors.PiutifyEditor();
  assert.equal(press(input, up), huge, "a newest entry larger than the read window loads intact");
  assert.equal(press(input, up), "older two");
  stop();

  f.install();
  const reloaded = editors.CustomEditor();
  assert.equal(press(reloaded, up), huge);
  assert.equal(press(reloaded, up), "older two");
  assert.equal(readFileSync(f.path, "utf8"), source);
  assert.deepEqual(f.errors, []);
});

test("cleanup restores inherited and existing own methods idempotently and leaves later overrides alone", (t) => {
  const f = fixture(t, '"persisted"\n');
  const prototype = CustomEditor.prototype;
  const addDescriptor = Object.getOwnPropertyDescriptor(prototype, "addToHistory");
  const handleDescriptor = Object.getOwnPropertyDescriptor(prototype, "handleInput");
  const nativeAdd = prototype.addToHistory;
  const nativeHandle = prototype.handleInput;
  assert.equal(addDescriptor, undefined, "the host inherits addToHistory from Editor");
  try {
    const stop = f.install();
    assert.notEqual(prototype.addToHistory, nativeAdd);
    assert.notEqual(prototype.handleInput, nativeHandle);
    stop();
    stop();
    assert.equal(Object.hasOwn(prototype, "addToHistory"), false);
    assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, "handleInput"), handleDescriptor);
    const local = editors.CustomEditor();
    assert.equal(press(local, up), "");
    local.addToHistory("local after cleanup");
    assert.equal(press(local, up), "local after cleanup");
    assert.deepEqual(journal(f.path), ["persisted"]);

    const otherAdd = function (this: CustomEditor, text: string) { nativeAdd.call(this, text); };
    const otherHandle = function (this: CustomEditor, data: string) { nativeHandle.call(this, data); };
    Object.defineProperty(prototype, "addToHistory", { configurable: true, writable: true, value: otherAdd });
    prototype.handleInput = otherHandle;
    const stopOwn = f.install();
    stopOwn();
    stopOwn();
    assert.equal(prototype.addToHistory, otherAdd);
    assert.equal(prototype.handleInput, otherHandle);

    const stopReplaced = f.install();
    prototype.addToHistory = otherAdd;
    prototype.handleInput = otherHandle;
    stopReplaced();
    stopReplaced();
    assert.equal(prototype.addToHistory, otherAdd);
    assert.equal(prototype.handleInput, otherHandle);
    assert.deepEqual(f.errors, []);
  } finally {
    Reflect.deleteProperty(prototype, "addToHistory");
    if (handleDescriptor) Object.defineProperty(prototype, "handleInput", handleDescriptor);
    else Reflect.deleteProperty(prototype, "handleInput");
  }
});

test("journal seeding appends older entries behind hydrated editor history", (t) => {
  const f = fixture(t, '"older journal prompt"\n');
  const prototype = InteractiveMode.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries");
  assert.ok(original);
  const render = function (
    this: { editor: { addToHistory(text: string): void } },
    _entries: unknown,
    options?: { populateHistory?: boolean },
  ) {
    if (options?.populateHistory) this.editor.addToHistory("hydrated current prompt");
  };
  Object.defineProperty(prototype, "renderSessionEntries", { ...original, value: render });
  let stop: (() => void) | undefined;
  try {
    stop = f.install();
    const input = editors.CustomEditor();
    const patchedRender = (prototype as unknown as Record<string, unknown>).renderSessionEntries as (
      this: { editor: CustomEditor },
      entries: unknown[],
      options: { populateHistory: boolean },
    ) => void;
    patchedRender.call({ editor: input }, [], { populateHistory: true });
    assert.equal(press(input, up), "hydrated current prompt");
    assert.equal(press(input, up), "older journal prompt");
    assert.equal(press(input, down), "hydrated current prompt");
    assert.equal(readFileSync(f.path, "utf8"), '"older journal prompt"\n');
    assert.deepEqual(f.errors, []);
  } finally {
    stop?.();
    Object.defineProperty(prototype, "renderSessionEntries", original);
  }
});
