import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, diffLines, DocumentOperations, escapeHtml, highlight, PromptDocumentModel, RequestError, resolveBlocks } from "./engine.js";
import type { EditorState, PromptBlock, PromptDocument, PromptProfile, PromptSnapshot, PromptSource } from "./model.ts";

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

test("disabled tools narrow composition without mutating the live snapshot", () => {
  const toolsText = "<tools>\n- read: Read\n- bash: Shell\n\nAdditional tools may be available.\n</tools>";
  const rulesText = "<rules>\n- Use bash for file operations like ls, rg, find\n- Use read to examine files instead of cat or sed.\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>";
  const skillsText = "The following skills provide specialized instructions for specific tasks.\nUse bash to load a skill's file when the task matches its description.\n</available_skills>";
  const current = snapshot({
    sources: [source("tools", toolsText), source("rules", rulesText), source("skills", skillsText)],
    defaultPrompt: [toolsText, rulesText, skillsText].join("\n\n"),
    tools: ["read", "bash"],
    toolSnippets: { read: "Read", bash: "Shell" },
    toolGuidelines: { read: ["Use read to examine files instead of cat or sed."], bash: ["Use bash for file operations like ls, rg, find"] },
    promptGuidelines: [],
  });
  const saved = profile({ blocks: [block("tools"), block("rules"), block("skills")], disabledTools: ["bash"] });
  const result = compose(saved, current);
  assert.deepEqual(result.tools, ["read"]);
  assert.match(result.prompt, /- read: Read/);
  assert.doesNotMatch(result.prompt, /- bash: Shell|Use bash for file operations|Use bash to load a skill/);
  assert.match(result.prompt, /- Use read to examine files instead of cat or sed/);
  assert.match(result.prompt, /Use the read tool to load a skill's file/);
  assert.equal(result.prompt, resolveBlocks(saved, current).map((item) => item.content).join("\n\n"));
  assert.equal(current.sources[0]!.text, toolsText);
  assert.equal(current.sources[1]!.text, rulesText);
  assert.equal(current.sources[2]!.text, skillsText);
  assert.equal(current.defaultPrompt, [toolsText, rulesText, skillsText].join("\n\n"));

  const noReaders = compose(profile({ blocks: [block("tools"), block("rules"), block("skills")], disabledTools: ["read", "bash"] }), current);
  assert.match(noReaders.prompt, /Load a skill's file when the task matches its description\./);
  assert.doesNotMatch(noReaders.prompt, /Use (read|bash)/);

  const raw = compose(profile({ mode: "raw", raw: "literal", blocks: [], disabledTools: ["bash"] }), current);
  assert.equal(raw.prompt, "literal");
  assert.deepEqual(raw.tools, ["read"]);

  const narrowed = compose(profile({ disabledTools: ["read"] }), snapshot());
  assert.deepEqual(narrowed.tools, []);
  assert.equal(narrowed.prompt, "context v1\n\npersona v1");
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

test("large line diffs above the argument limit append tails, fallbacks, and suffixes", () => {
  const big = Array.from({ length: 150_000 }, (_, index) => `line ${index}`);
  const dp = diffLines("a", big.join("\n"));
  assert.equal(dp.length, big.length + 1);
  assert.equal(dp[0]!.type, "remove");
  assert.equal(dp.at(-1)!.text, `line ${big.length - 1}`);
  const fallback = diffLines(Array.from({ length: 10 }, (_, index) => `small ${index}`).join("\n"), big.join("\n"));
  assert.equal(fallback.filter((line) => line.type === "remove").length, 10);
  assert.equal(fallback.filter((line) => line.type === "add").length, big.length);
  const suffix = diffLines(["a", ...big].join("\n"), ["b", ...big].join("\n"));
  assert.deepEqual(suffix.filter((line) => line.type === "remove").map((line) => line.text), ["a"]);
  assert.deepEqual(suffix.filter((line) => line.type === "add").map((line) => line.text), ["b"]);
  assert.equal(suffix.filter((line) => line.type === "same").length, big.length);
  assert.equal(suffix.at(-1)!.text, big.at(-1));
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

test("custom sections with native ids keep their text and interpolation when tools are disabled", () => {
  const toolsText = "CUSTOM TOOLS\n- keep me";
  const rulesText = "CUSTOM RULES";
  const skillsText = "The following skills provide specialized instructions for specific tasks.\nUse bash to load a skill's file when the task matches its description.\n</available_skills>";
  const current = snapshot({
    sources: [
      source("tools", toolsText, { kind: "extension" }),
      source("rules", rulesText, { kind: "extension" }),
      source("skills", skillsText, { kind: "extension" }),
    ],
    defaultPrompt: [toolsText, rulesText, skillsText].join("\n\n"),
    tools: ["read", "bash"],
    toolSnippets: { read: "Read", bash: "Shell" },
    toolGuidelines: { read: ["Use read."], bash: ["Use bash."] },
    promptGuidelines: [],
  });
  const saved = profile({ blocks: [block("tools"), block("rules"), block("skills")], disabledTools: ["bash"] });
  const result = compose(saved, current);
  assert.equal(result.prompt, current.defaultPrompt);
  assert.deepEqual(result.tools, ["read"]);
  assert.deepEqual(result.blocks.map((item) => item.content), [toolsText, rulesText, skillsText]);
  assert.deepEqual(result.blocks.map((item) => item.kind), ["extension", "extension", "extension"]);
  const interpolated = compose(profile({
    mode: "raw", raw: "{{section:tools}}|{{pi}}", blocks: [], interpolate: true, disabledTools: ["bash"],
  }), current);
  assert.equal(interpolated.prompt, `${toolsText}|${current.defaultPrompt}`);
});

test("disabled profile tools are removed from previewed persona capabilities", () => {
  const persona = "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read, bash, delegate.\nbash accepts only these vetted commands: echo, ls.\n</golden_ratio_persona>";
  const current = snapshot({
    sources: [source("golden_ratio_persona", persona, { kind: "extension" }), source("golden_ratio_subagents", "<golden_ratio_subagents>\nchild: helper\n</golden_ratio_subagents>")],
    defaultPrompt: persona + "\n\n<golden_ratio_subagents>\nchild: helper\n</golden_ratio_subagents>",
    tools: ["read", "bash", "delegate"],
  });
  const active = profile({ blocks: [block("golden_ratio_persona"), block("golden_ratio_subagents")], disabledTools: ["bash", "delegate"] });
  const composed = compose(active, current);
  assert.deepEqual(composed.tools, ["read"]);
  assert.equal(composed.prompt, "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read.\n</golden_ratio_persona>");
  const none = compose(profile({ blocks: [block("golden_ratio_persona")], disabledTools: ["read", "bash", "delegate"] }), snapshot({
    sources: [source("golden_ratio_persona", persona, { kind: "extension" })], defaultPrompt: persona, tools: ["read", "bash", "delegate"],
  }));
  assert.equal(none.prompt, "<golden_ratio_persona>\nPERSONA\n\nno tools are allowed.\n</golden_ratio_persona>");
});

test("legacy snapshots without kind rewrite only canonical generated section shapes", () => {
  const canonicalTools = "<tools>\n- read: Read\n- bash: Shell\n\nAdditional tools may be available.\n</tools>";
  const legacy = snapshot({
    sources: [{ id: "tools", name: "tools", text: canonicalTools, paths: [] } as unknown as PromptSource],
    defaultPrompt: canonicalTools,
    tools: ["read", "bash"],
  });
  const native = compose(profile({ blocks: [block("tools")], disabledTools: ["bash"] }), legacy);
  assert.equal(native.prompt, "<tools>\n- read: Read\n\nAdditional tools may be available.\n</tools>");
  const custom = snapshot({
    sources: [{ id: "tools", name: "tools", text: "- read: custom\n- bash: custom", paths: [] } as unknown as PromptSource],
    defaultPrompt: "- read: custom\n- bash: custom",
    tools: ["read", "bash"],
  });
  assert.equal(compose(profile({ blocks: [block("tools")], disabledTools: ["bash"] }), custom).prompt,
    "- read: custom\n- bash: custom");
});

test("disabling delegate suppresses the subagent section without reporting its saved block missing", () => {
  const subagents = "<golden_ratio_subagents>\nchild: helper\n</golden_ratio_subagents>";
  const current = snapshot({
    sources: [source("golden_ratio_subagents", subagents, { kind: "extension" })],
    defaultPrompt: subagents,
    tools: ["read", "bash", "delegate"],
  });
  const saved = profile({ blocks: [block("golden_ratio_subagents", { name: "Subagents" })], disabledTools: ["delegate"] });
  const result = compose(saved, current);
  assert.equal(result.prompt, "");
  assert.deepEqual(result.missing, []);
  assert.equal(result.blocks[0]!.available, true);
  assert.equal(result.blocks[0]!.suppressed, true);
  assert.equal(result.blocks[0]!.suppressedBy, "disabled-tool:delegate");
  assert.equal(result.blocks[0]!.rendered, "");
  const resolved = resolveBlocks(saved, current);
  assert.equal(resolved[0]!.available, true);
  assert.equal(resolved[0]!.suppressed, true);
  assert.equal(compose(profile({ blocks: [], includeNew: true, disabledTools: ["delegate"] }), current).blocks.length, 0);

  saved.disabledTools = [];
  const restored = compose(saved, current);
  assert.equal(restored.prompt, subagents);
  assert.deepEqual(restored.missing, []);
  assert.equal(restored.blocks[0]!.suppressed, false);
  assert.equal(restored.blocks[0]!.rendered, subagents);
});

test("highlighting attributes escaped entities in opening tags as single tokens", () => {
  const line = '<project_instructions path="/workspace/AGENTS.md">text</project_instructions>';
  assert.equal(highlight(line), [
    '<span class="syntax-tag">&lt;project_instructions path=&quot;/workspace/AGENTS.md&quot;&gt;</span>',
    'text',
    '<span class="syntax-tag">&lt;/project_instructions&gt;</span>',
  ].join(""));
  const mixed = highlight('<tag a="1 &amp; 2" b=\'x\' disabled>{{cwd}}</tag>');
  assert.equal(mixed.replace(/<span class="syntax-(?:heading|tag|variable|code)">|<\/span>/g, ""), escapeHtml('<tag a="1 &amp; 2" b=\'x\' disabled>{{cwd}}</tag>'));
  assert.match(mixed, /<span class="syntax-tag">&lt;tag a=&quot;1 &amp;amp; 2&quot; b=&#39;x&#39; disabled&gt;<\/span><span class="syntax-variable">\{\{cwd\}\}<\/span><span class="syntax-tag">&lt;\/tag&gt;<\/span>/);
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


function editorState(overrides: Partial<EditorState> = {}): EditorState {
  const saved = profile();
  return {
    config: { version: 2, enabled: true, active: saved.id, profiles: [saved] },
    revision: "r1",
    history: [{ id: "rev-1", at: "2026-01-01T00:00:00.000Z", name: "fixture" }],
    snapshot: snapshot(),
    applied: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

test("document model owns dirty state, pending variables, undo grouping, and replacements without a DOM", () => {
  let now = 1_000;
  const model = new PromptDocumentModel(() => now);
  const state = editorState();
  state.config.profiles[0]!.disabledTools = ["bash"];
  model.reset(state);
  assert.equal(model.loaded, true);
  assert.equal(model.isDirty(), false);
  assert.deepEqual(model.knownTools, ["read", "bash"]);
  const initialGeneration = model.draftGeneration;

  assert.equal(model.mutate((draft) => { draft.profiles[0]!.name = "Renamed"; }, "name"), true);
  assert.equal(model.isDirty(), true);
  assert.ok(model.draftGeneration > initialGeneration);
  assert.equal(model.mutate((draft) => { draft.profiles[0]!.name = "Renamed"; }, "name"), false, "identical mutations do not add history");

  model.mutate((draft) => { draft.profiles[0]!.variables.cwd = "/first"; }, "group");
  model.mutate((draft) => { draft.profiles[0]!.variables.model = "/second"; }, "group");
  now = 2_000;
  model.mutate((draft) => { draft.profiles[0]!.variables.provider = "/third"; }, "group");
  assert.equal(model.undoStack.length, 3, "edits inside the grouping window share one undo entry");
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.variables.provider, undefined);
  assert.equal(model.draft.profiles[0]!.variables.model, "/second");
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.variables.model, undefined);
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.name, "fixture");
  assert.equal(model.isDirty(), false);
  assert.equal(model.undo(), false);
  assert.equal(model.undo(true), true);
  assert.equal(model.draft.profiles[0]!.name, "Renamed");

  model.setPendingVariable("scratch", "");
  assert.equal(model.isDirty(), true);
  const pendingGeneration = model.draftGeneration;
  assert.equal(model.clearPendingVariable(), true);
  assert.equal(model.hasPendingVariable(), false);
  assert.equal(model.isDirty(), true, "clearing pending input does not discard an edited draft");
  assert.ok(model.draftGeneration > pendingGeneration);
  assert.equal(model.clearPendingVariable(), false);

  const recovered = structuredClone(model.saved);
  recovered.profiles[0]!.name = "Recovered";
  assert.equal(model.replaceDraft(recovered), true);
  assert.equal(model.draft.profiles[0]!.name, "Recovered");
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.name, "Renamed");
  assert.equal(model.replaceDraft(structuredClone(model.draft)), false, "identical replacement is ignored");
});

test("document model applies refresh, save, and keep-draft conflict transitions", () => {
  const model = new PromptDocumentModel();
  const initial = editorState();
  model.reset(initial);
  model.mutate((draft) => { draft.profiles[0]!.name = "Local"; });

  const clean = editorState();
  clean.revision = "r2";
  clean.config.profiles[0]!.name = "Remote";
  clean.applied = { at: "now", profile: "fixture", prompt: "applied" };
  model.applyRefresh(clean);
  assert.equal(model.conflict, true, "dirty drafts conflict with a newer revision");
  assert.equal(model.remote, clean);
  assert.equal(model.draft.profiles[0]!.name, "Local");
  assert.equal(model.applied?.prompt, "applied");
  assert.equal(model.keepDraft(), true);
  assert.equal(model.conflict, false);
  assert.equal(model.remote, null);
  assert.equal(model.revision, "r2");
  assert.equal(model.saved.profiles[0]!.name, "Remote");
  assert.equal(model.draft.profiles[0]!.name, "Local");
  assert.equal(model.isDirty(), true);

  const result: PromptDocument = { config: structuredClone(model.draft), revision: "r3", history: [] };
  model.applySave(result, false);
  assert.equal(model.revision, "r3");
  assert.equal(model.saved.profiles[0]!.name, "Local");
  assert.equal(model.draft.profiles[0]!.name, "Local");
  assert.equal(model.isDirty(), false);

  const cleanModel = new PromptDocumentModel();
  cleanModel.reset(initial);
  const remote = editorState({ revision: "r9" });
  remote.config.profiles[0]!.name = "Remote clean";
  cleanModel.applyRefresh(remote);
  assert.equal(cleanModel.conflict, false);
  assert.equal(cleanModel.draft.profiles[0]!.name, "Remote clean", "clean drafts follow the newer revision");
  assert.equal(cleanModel.revision, "r9");

  const reverted = new PromptDocumentModel();
  reverted.reset(initial);
  reverted.mutate((draft) => { draft.profiles[0]!.name = "Local"; });
  const conflict = editorState({ revision: "r2" });
  conflict.config.profiles[0]!.name = "Remote";
  reverted.applyRefresh(conflict);
  assert.equal(reverted.conflict, true);
  reverted.applyRefresh(initial);
  assert.equal(reverted.conflict, false, "remote reverting to the local base clears a stale conflict");
  assert.equal(reverted.remote, null);
  assert.equal(reverted.draft.profiles[0]!.name, "Local");
  assert.equal(reverted.revision, initial.revision);
});

test("grouped edits returning to their starting state leave no no-op undo entries", () => {
  let now = 0;
  const model = new PromptDocumentModel(() => now);
  model.reset(editorState());
  model.mutate((draft) => { draft.profiles[0]!.variables.a = "1"; }, "variable");
  model.mutate((draft) => { delete draft.profiles[0]!.variables.a; }, "variable");
  assert.equal(model.undoStack.length, 0);
  assert.equal(model.undo(), false);
  assert.equal(model.isDirty(), false);
  model.mutate((draft) => { draft.profiles[0]!.variables.a = "1"; }, "variable");
  assert.equal(model.undoStack.length, 1, "a new edit after a discarded group records its own starting point");
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.variables.a, undefined);

  now = 2_000;
  model.mutate((draft) => { draft.profiles[0]!.name = "Renamed"; }, "name");
  now = 4_000;
  model.mutate((draft) => { draft.profiles[0]!.variables.b = "2"; }, "other");
  model.mutate((draft) => { delete draft.profiles[0]!.variables.b; }, "other");
  assert.equal(model.undoStack.length, 1);
  assert.equal(model.undo(), true);
  assert.equal(model.draft.profiles[0]!.name, "fixture");
});

test("document operations reject overlapping saves, report failures, and preserve newer drafts", async () => {
  const model = new PromptDocumentModel();
  model.reset(editorState());
  const saveRequest = deferred<PromptDocument>();
  const stateRequest = deferred<EditorState>();
  let stateCalls = 0;
  const ops = new DocumentOperations({
    model,
    transport: {
      state: () => { stateCalls++; return stateRequest.promise; },
      save: () => saveRequest.promise,
      history: async () => { throw new Error("unused"); },
    },
  });
  ops.onChange = () => {};
  model.mutate((draft) => { draft.profiles[0]!.name = "First"; });
  const saving = ops.save();
  assert.equal(ops.operationIs("Save"), true);
  await ops.save();
  assert.equal(stateCalls, 0, "a second save while one is active is ignored");
  saveRequest.resolve({ config: structuredClone(model.draft), revision: "r2", history: [] });
  await saving;
  assert.equal(model.revision, "r2");
  assert.equal(ops.notice, "Applied");
  assert.equal(ops.failure, null);

  const failure = deferred<EditorState>();
  const failing = new DocumentOperations({
    model,
    transport: {
      state: () => failure.promise,
      save: async () => { throw new Error("nope"); },
      history: async () => { throw new Error("unused"); },
    },
    describeError: (error) => error instanceof Error ? error.message : String(error),
  });
  const reload = failing.reload();
  model.setPendingVariable("pending", "value");
  failure.resolve(editorState({ revision: "r3" }));
  await reload;
  assert.match(failing.failure?.message ?? "", /Reload failed.*draft changed during reload/);
  assert.equal(model.draft.profiles[0]!.name, "First", "reload never discards a draft changed in flight");
  assert.equal(model.pendingVariable.name, "pending");
  assert.equal(model.revision, "r2");
});

test("document operations retain revision-conflict handling and refresh remote state", async () => {
  const model = new PromptDocumentModel();
  model.reset(editorState());
  model.mutate((draft) => { draft.profiles[0]!.name = "Local conflict"; });
  const remote = editorState({ revision: "r2" });
  remote.config.profiles[0]!.name = "Remote conflict";
  const saveRequest = deferred<PromptDocument>();
  const ops = new DocumentOperations({
    model,
    transport: {
      state: async () => remote,
      save: () => saveRequest.promise,
      history: async () => { throw new Error("unused"); },
    },
    describeError: (error) => error instanceof Error ? error.message : String(error),
  });
  const saving = ops.save();
  saveRequest.reject(new RequestError(409, "revision conflict"));
  await saving;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.conflict, true);
  const failure = ops.failure;
  assert.ok(failure);
  assert.equal(failure.task, "Save");
  assert.match(failure.message, /revision conflict/);
  assert.equal(model.draft.profiles[0]!.name, "Local conflict");
  assert.equal(model.remote?.revision, "r2");
  assert.equal(ops.keepDraft(), true);
  assert.equal(model.conflict, false);
  assert.equal(model.saved.profiles[0]!.name, "Remote conflict");
  assert.equal(model.draft.profiles[0]!.name, "Local conflict");
  assert.equal(model.revision, "r2");
});

test("document operations keep ownership across overlapping reload, recovery, save, and refresh", async () => {
  const model = new PromptDocumentModel();
  model.reset(editorState());
  const historyRequest = deferred<PromptConfigLike>();
  const reloadRequest = deferred<EditorState>();
  const ops = new DocumentOperations({
    model,
    transport: {
      state: () => reloadRequest.promise,
      save: async () => ({ config: structuredClone(model.draft), revision: "r2", history: [] }),
      history: () => historyRequest.promise,
    },
  });
  const recovering = ops.recover("rev-1");
  const reloading = ops.reload();
  const stale = editorState();
  stale.config.profiles[0]!.name = "Stale recovery";
  historyRequest.resolve(stale.config);
  await recovering;
  assert.notEqual(model.draft.profiles[0]!.name, "Stale recovery", "a newer reload supersedes recovery");
  const reloaded = editorState({ revision: "r3" });
  reloaded.config.profiles[0]!.name = "Reloaded";
  reloadRequest.resolve(reloaded);
  await reloading;
  assert.equal(model.draft.profiles[0]!.name, "Reloaded");

  const overlapState = deferred<EditorState>();
  const overlapSave = deferred<PromptDocument>();
  const racing = new DocumentOperations({
    model,
    transport: {
      state: () => overlapState.promise,
      save: () => overlapSave.promise,
      history: async () => stale.config,
    },
  });
  const reloadRace = racing.reload();
  model.mutate((draft) => { draft.profiles[0]!.name = "Save wins"; });
  const saveRace = racing.save();
  const written: PromptDocument = { config: structuredClone(model.draft), revision: "r4", history: [] };
  overlapSave.resolve(written);
  await saveRace;
  overlapState.resolve(editorState({ revision: "r5" }));
  await reloadRace;
  assert.equal(model.revision, "r4");
  assert.equal(model.draft.profiles[0]!.name, "Save wins");

  const refreshFailure = deferred<EditorState>();
  const refreshOps = new DocumentOperations({
    model,
    transport: {
      state: () => refreshFailure.promise,
      save: async () => ({ config: structuredClone(model.draft), revision: "r6", history: [] }),
      history: async () => stale.config,
    },
    describeError: (error) => error instanceof Error ? error.message : String(error),
  });
  const refreshing = refreshOps.refresh();
  model.mutate((draft) => { draft.profiles[0]!.name = "Saved draft"; });
  const latestSave = refreshOps.save();
  await latestSave;
  refreshFailure.reject(new Error("late refresh failure"));
  await refreshing;
  assert.equal(model.revision, "r6");
  assert.equal(model.draft.profiles[0]!.name, "Saved draft");
  assert.equal(refreshOps.failure, null, "stale refresh failure cannot overwrite a successful save");
});

type PromptConfigLike = EditorState["config"];
