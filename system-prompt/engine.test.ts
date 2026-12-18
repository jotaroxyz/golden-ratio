import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, diffLines, escapeHtml, highlight, resolveBlocks } from "./engine.js";
import type { PromptBlock, PromptProfile, PromptSnapshot, PromptSource } from "./model.ts";

function source(id: string, text: string, overrides: Partial<PromptSource> = {}): PromptSource {
  return { id, name: id, kind: "pi", text, paths: [], ...overrides };
}

function block(sourceId: string, overrides: Partial<PromptBlock> = {}): PromptBlock {
  return { id: `saved:${sourceId}`, name: sourceId, source: sourceId, enabled: true, text: null, ...overrides };
}

function profile(overrides: Partial<PromptProfile> = {}): PromptProfile {
  return {
    id: "fixture", name: "fixture", mode: "blocks", raw: "",
    blocks: ["context", "persona", "tools"].map((id) => block(id)),
    includeNew: false, interpolate: false, variables: {}, disabledTools: [], ...overrides,
  };
}

function snapshot(overrides: Partial<PromptSnapshot> = {}): PromptSnapshot {
  return {
    sources: [
      source("context", "context v1", { kind: "context", paths: ["/workspace/AGENTS.md"] }),
      source("persona", "persona v1", { kind: "extension", paths: ["/agent/personas/reviewer.md"] }),
      source("tools", "tools: read"),
    ],
    defaultPrompt: "complete native prompt",
    variables: { cwd: "/workspace", model: "fixture-model", provider: "fixture-provider", tools: "read", "project.name": "fixture project" },
    cwd: "/workspace", model: "fixture-model", provider: "fixture-provider", contextWindow: 100_000,
    tools: ["read"], files: [{ path: "/workspace/AGENTS.md", content: "context v1" }], skills: [],
    capturedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

function assertDiff(before: string, after: string) {
  const lines = diffLines(before, after);
  for (const line of lines) {
    assert.ok(["same", "remove", "add"].includes(line.type), `unexpected diff operation: ${line.type}`);
    assert.equal(line.text.includes("\n"), false, "each operation contains one line");
  }
  assert.equal(lines.filter((line) => line.type !== "add").map((line) => line.text).join("\n"), before, "diff reconstructs the original prompt");
  assert.equal(lines.filter((line) => line.type !== "remove").map((line) => line.text).join("\n"), after, "diff reconstructs the composed prompt");
  return lines;
}

test("live context, persona, and tools resolve from the current snapshot on every call", () => {
  const saved = profile();
  const original = structuredClone(saved);
  const first = snapshot();
  const firstPrompt = "context v1\n\npersona v1\n\ntools: read";
  assert.equal(compose(saved, first).prompt, firstPrompt);
  assert.deepEqual(resolveBlocks(saved, first).map((item) => item.content), ["context v1", "persona v1", "tools: read"]);

  const next = snapshot({
    sources: [
      source("tools", "tools: bash"),
      source("persona", "persona v2", { kind: "extension", paths: ["/agent/personas/architect.md"] }),
      source("context", "context v2", { kind: "context", paths: ["/other/AGENTS.md"] }),
    ],
    defaultPrompt: "different complete native prompt", cwd: "/other", tools: ["bash"],
    files: [{ path: "/other/AGENTS.md", content: "context v2" }],
  });
  const resolved = resolveBlocks(saved, next);
  assert.deepEqual(resolved.map((item) => item.content), ["context v2", "persona v2", "tools: bash"]);
  assert.deepEqual(resolved.map((item) => item.kind), ["context", "extension", "pi"]);
  assert.deepEqual(resolved.map((item) => item.paths), [["/other/AGENTS.md"], ["/agent/personas/architect.md"], []]);
  assert.ok(resolved.every((item) => item.live && item.available));
  assert.equal(compose(saved, next).prompt, "context v2\n\npersona v2\n\ntools: bash");

  next.sources[0]!.text = "tools: read, bash";
  assert.equal(compose(saved, next).prompt, "context v2\n\npersona v2\n\ntools: read, bash", "reusing a snapshot object must not cache its old text");
  assert.equal(compose(saved, first).prompt, firstPrompt);
  assert.deepEqual(saved, original, "resolution must not persist native text into the profile");
});

test("a native override edits only its chosen block and null restores live text", () => {
  const saved = profile({ blocks: [block("context"), block("persona", { text: "  edited persona\n " }), block("tools")] });
  assert.equal(compose(saved, snapshot()).prompt, "context v1\n\n  edited persona\n \n\ntools: read");
  const next = snapshot({ sources: [source("context", "context v2"), source("persona", "persona v2"), source("tools", "tools: bash")] });
  const result = compose(saved, next);
  assert.equal(result.prompt, "context v2\n\n  edited persona\n \n\ntools: bash");
  assert.deepEqual(result.blocks.map((item) => item.live), [true, false, true]);
  assert.deepEqual(next.sources.map((item) => item.text), ["context v2", "persona v2", "tools: bash"]);

  saved.blocks[1]!.text = "";
  assert.equal(compose(saved, next).prompt, "context v2\n\ntools: bash", "an empty override must not fall back to native text");
  saved.blocks[1]!.text = null;
  assert.equal(compose(saved, next).prompt, "context v2\n\npersona v2\n\ntools: bash");
});

test("block toggles and order control composition while custom whitespace stays exact", () => {
  const custom = "  custom\ntext\t ";
  const saved = profile({ blocks: [
    block("notes", { source: null, text: custom }), block("tools"), block("context", { enabled: false }),
    block("empty", { source: null, text: "" }), block("persona"),
  ] });
  const current = snapshot();
  const result = compose(saved, current);
  assert.equal(result.prompt, `${custom}\n\ntools: read\n\npersona v1`);
  assert.equal(result.blocks.length, 5, "disabled and empty blocks stay editable");
  assert.equal(result.blocks[0]!.available, true);
  assert.equal(result.blocks[0]!.kind, "custom");
  assert.equal(result.stats.enabled, 4);
  assert.equal(result.stats.total, 5);

  saved.blocks[2]!.enabled = true;
  assert.equal(compose(saved, current).prompt, `${custom}\n\ntools: read\n\ncontext v1\n\npersona v1`);
  saved.blocks.reverse();
  assert.equal(compose(saved, current).prompt, `persona v1\n\ncontext v1\n\ntools: read\n\n${custom}`);
  for (const item of saved.blocks) item.enabled = false;
  const empty = compose(saved, current);
  assert.equal(empty.prompt, "");
  assert.deepEqual(empty.stats, { tokens: 0, characters: 0, lines: 0, enabled: 0, total: 5 });
});

for (const includeNew of [false, true]) {
  test(`includeNew=${includeNew} controls newly appearing sources without duplicating saved references`, () => {
    const saved = profile({ includeNew, blocks: [
      block("persona", { text: "saved persona" }), block("context", { enabled: false }),
      block("notes", { source: null, text: "custom notes" }),
    ] });
    const original = structuredClone(saved);
    const initial = snapshot({ sources: [source("context", "context v1"), source("persona", "persona v1")] });
    assert.equal(compose(saved, initial).prompt, "saved persona\n\ncustom notes");
    const next = snapshot({ sources: [
      source("tools", "tools: bash"), source("context", "context v2"), source("persona", "persona v2"),
      source("extension:extra", "new extension", { kind: "extension" }),
    ] });
    const result = compose(saved, next);
    assert.deepEqual(result.blocks.map((item) => item.source), includeNew ? ["persona", "context", null, "tools", "extension:extra"] : ["persona", "context", null]);
    assert.equal(result.prompt, includeNew ? "saved persona\n\ncustom notes\n\ntools: bash\n\nnew extension" : "saved persona\n\ncustom notes");
    if (includeNew) {
      assert.ok(result.blocks.slice(3).every((item) => item.enabled && item.live && item.available));
      assert.deepEqual(result.blocks.slice(3).map((item) => item.name), ["tools", "extension:extra"]);
    }
    const repeated = compose(saved, next);
    assert.deepEqual(repeated.blocks, result.blocks, "repeated discovery must not accumulate blocks");
    assert.equal(compose(saved, initial).prompt, "saved persona\n\ncustom notes");
    assert.deepEqual(saved, original, "discovery must not mutate the saved profile");
  });
}

test("missing live natives render empty and diagnose while overrides and custom blocks still work", () => {
  const saved = profile({ blocks: [
    block("context", { name: "project context" }), block("persona", { enabled: false }),
    block("tools", { text: "offline tool instructions" }), block("notes", { source: null, text: "custom notes" }),
  ] });
  const current = snapshot({ sources: [] });
  const result = compose(saved, current);
  assert.equal(result.prompt, "offline tool instructions\n\ncustom notes");
  assert.deepEqual(result.missing, ["project context"], "only enabled live missing sources need a diagnostic");
  assert.deepEqual(result.blocks.map((item) => item.rendered), ["", "", "offline tool instructions", "custom notes"]);
  assert.deepEqual(result.blocks.map((item) => item.available), [false, false, false, true]);
  assert.deepEqual(result.blocks.map((item) => item.live), [true, true, false, false]);
  assert.deepEqual(result.blocks[0]!.paths, []);

  saved.blocks[0]!.enabled = false;
  assert.deepEqual(compose(saved, current).missing, []);
  saved.blocks[2]!.text = "";
  assert.equal(compose(saved, current).prompt, "custom notes");
});

for (const raw of ["  {{cwd}} {{pi}} {{section:context}} {{unknown}} ${cwd}\n</textarea><script>literal()</script>\r\n\t ", ""]) {
  test(`raw mode preserves ${raw === "" ? "an explicit empty prompt" : "literal text and whitespace"}`, () => {
    const saved = profile({ mode: "raw", raw, includeNew: true, blocks: [block("notes", { source: null, text: "block text must not enter raw mode" })] });
    const result = compose(saved, snapshot());
    assert.equal(result.prompt, raw);
    assert.deepEqual(result.unresolved, []);
    assert.equal(result.stats.characters, raw.length);
    assert.equal(result.stats.lines, raw === "" ? 0 : raw.split("\n").length);
  });
}

for (const mode of ["raw", "blocks"] as const) {
  test(`${mode} interpolation is opt-in, single-pass, and reports unchanged unknown variables`, () => {
    const template = "{{ cwd }}|{{model}}|{{provider}}|{{tools}}|{{project.name}}|{{empty}}|{{custom}}|{{section:context}}|{{pi}}|{{ unknown }}|{{unknown}}|{{section:absent}}|{{toString}}|{{constructor}}";
    const saved = profile({
      mode, raw: template, blocks: [block("template", { source: null, text: template })],
      variables: { cwd: "/profile", "project.name": "custom project", empty: "", custom: "{{cwd}} {{inside.custom}} $&" },
    });
    const current = snapshot({
      defaultPrompt: "native {{cwd}} {{inside.pi}}",
      sources: [source("context", "context {{model}} {{inside.section}}")],
    });
    const literal = compose(saved, current);
    assert.equal(literal.prompt, template);
    assert.deepEqual(literal.unresolved, []);

    saved.interpolate = true;
    const expanded = compose(saved, current);
    assert.equal(expanded.prompt, "/profile|fixture-model|fixture-provider|read|custom project||{{cwd}} {{inside.custom}} $&|context {{model}} {{inside.section}}|native {{cwd}} {{inside.pi}}|{{ unknown }}|{{unknown}}|{{section:absent}}|{{toString}}|{{constructor}}");
    assert.deepEqual([...expanded.unresolved].sort(), ["constructor", "section:absent", "toString", "unknown"], "unknown keys are deduplicated; replacement contents are never scanned again");
  });

  test(`${mode} custom variables override builtins including pi and section:ID`, () => {
    const template = "{{cwd}}|{{pi}}|{{section:context}}";
    const saved = profile({
      mode, raw: template, blocks: [block("template", { source: null, text: template })], interpolate: true,
      variables: { cwd: "", pi: "custom pi", "section:context": "custom section" },
    });
    const result = compose(saved, snapshot());
    assert.equal(result.prompt, "|custom pi|custom section");
    assert.deepEqual(result.unresolved, []);
  });
}

test("live native source text is never interpolated even when the profile enables variables", () => {
  const texts = ["context {{cwd}} {{live.unknown}}", "persona {{pi}} {{live.unknown}}", "tools {{section:context}} {{live.unknown}}"] as const;
  const current = snapshot({ sources: [
    source("context", texts[0], { kind: "context" }), source("persona", texts[1], { kind: "extension" }), source("tools", texts[2]),
  ] });
  const saved = profile({
    includeNew: true, interpolate: true, variables: { cwd: "expanded cwd", pi: "expanded pi" },
    blocks: [block("context"), block("persona")],
  });
  const result = compose(saved, current);
  assert.equal(result.prompt, texts.join("\n\n"));
  assert.deepEqual(result.blocks.map((item) => item.rendered), texts);
  assert.ok(result.blocks.every((item) => item.live));
  assert.deepEqual(result.unresolved, [], "variable-like source text must not create diagnostics");

  saved.blocks[1]!.text = "override {{cwd}}";
  const edited = compose(saved, current);
  assert.equal(edited.prompt, `${texts[0]}\n\noverride expanded cwd\n\n${texts[2]}`);
  assert.deepEqual(edited.unresolved, []);
});

for (const { name, before, after } of [
  { name: "empty prompts", before: "", after: "" },
  { name: "unchanged lines", before: "head\n\n界\n", after: "head\n\n界\n" },
  { name: "edits", before: "head\nold\ntail", after: "head\nnew\ntail" },
  { name: "insertions", before: "head\ntail", after: "first\nhead\ninserted\ntail\nlast" },
  { name: "deletions", before: "first\nhead\nremoved\ntail\nlast", after: "head\ntail" },
  { name: "inserting into empty", before: "", after: "\nadded\n" },
  { name: "deleting to empty", before: "\nremoved\n", after: "" },
  { name: "blank lines and a trailing newline", before: "a\n\nb\n", after: "\na\nb\n\n" },
  { name: "whitespace, CRLF, and unicode", before: " a\r\n界\n", after: "a\r\n🌻\n\n" },
]) {
  test(`line diff reconstructs before and after for ${name}`, () => {
    const lines = assertDiff(before, after);
    if (before === after) assert.deepEqual(lines, before === "" ? [] : before.split("\n").map((text) => ({ type: "same", text })));
    else assert.ok(lines.some((line) => line.type !== "same"));
  });
}

test("line diff retains shared context between edits, insertions, and deletions", () => {
  const lines = assertDiff("head\nold\nmiddle\nremoved\ntail\n", "head\nnew\nmiddle\ntail\nadded\n");
  assert.deepEqual(lines, [
    { type: "same", text: "head" }, { type: "remove", text: "old" }, { type: "add", text: "new" },
    { type: "same", text: "middle" }, { type: "remove", text: "removed" }, { type: "same", text: "tail" },
    { type: "add", text: "added" }, { type: "same", text: "" },
  ]);
});

test("large line diffs use the bounded path while preserving common prefixes and suffixes", () => {
  const prefix = ["shared prefix", ""];
  const suffix = ["", "shared suffix"];
  const removed = Array.from({ length: 1_200 }, (_, index) => `old ${index}`);
  const added = Array.from({ length: 1_200 }, (_, index) => `new ${index}`);
  removed[600] = added[600] = "shared internal line";
  const lines = assertDiff([...prefix, ...removed, ...suffix].join("\n"), [...prefix, ...added, ...suffix].join("\n"));
  assert.deepEqual(lines.filter((line) => line.type === "same").map((line) => line.text), [...prefix, ...suffix]);
  assert.deepEqual(lines.filter((line) => line.type === "remove").map((line) => line.text), removed);
  assert.deepEqual(lines.filter((line) => line.type === "add").map((line) => line.text), added);
});

test("HTML escaping preserves hostile text as text, including preexisting entities", () => {
  assert.equal(escapeHtml("&<>\"'"), "&amp;&lt;&gt;&quot;&#39;");
  assert.equal(escapeHtml('</textarea><script>alert("x")</script>&lt;svg&gt;&#60;img&#62;'), "&lt;/textarea&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;lt;svg&amp;gt;&amp;#60;img&amp;#62;");
  assert.equal(escapeHtml("plain\n界"), "plain\n界");
  assert.equal(escapeHtml(""), "");
});

test("highlighting marks headings, tags, variables, and code without changing their text", () => {
  assert.equal(highlight("# heading\n<tools>\n{{cwd}}\n`read`\n</tools>\n"), [
    '<span class="syntax-heading"># heading</span>', '<span class="syntax-tag">&lt;tools&gt;</span>',
    '<span class="syntax-variable">{{cwd}}</span>', '<span class="syntax-code">`read`</span>',
    '<span class="syntax-tag">&lt;/tools&gt;</span>', "",
  ].join("\n"));
  assert.equal(highlight(""), "");
});

test("highlighting hostile HTML emits only safe syntax spans and escaped source text", () => {
  const hostile = [
    '# </span><script>alert("heading")</script> & \'',
    '<img src=x onerror="alert(1)"></textarea><svg onload=alert(1)>',
    '`</span><iframe src="javascript:alert(1)"> & \'`',
    '{{</span><svg onload=alert("variable")>}}',
    '&lt;script&gt; &#60;img src=x onerror=alert(1)&#62;',
  ].join("\n");
  const rendered = highlight(hostile);
  const unwrapped = rendered.replace(/<span class="syntax-(?:heading|tag|variable|code)">|<\/span>/g, "");
  assert.equal(unwrapped, escapeHtml(hostile), "only engine-owned spans may become HTML; source characters stay escaped");
  assert.doesNotMatch(unwrapped, /[<>]/);
});
