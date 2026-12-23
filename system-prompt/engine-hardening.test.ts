import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, escapeHtml, highlight } from "./engine.js";
import type { PromptBlock, PromptProfile, PromptSnapshot, PromptSource } from "./model.ts";

function source(id: string, text: string, overrides: Partial<PromptSource> = {}): PromptSource {
  return { id, name: id, kind: "pi", text, paths: [], ...overrides };
}

function block(sourceId: string): PromptBlock {
  return { id: `saved:${sourceId}`, name: sourceId, source: sourceId, enabled: true, text: null };
}

function profile(overrides: Partial<PromptProfile> = {}): PromptProfile {
  return {
    id: "fixture", name: "fixture", mode: "blocks", raw: "", blocks: [block("golden_ratio_persona")],
    includeNew: false, interpolate: false, variables: {}, disabledTools: [], ...overrides,
  };
}

function snapshot(overrides: Partial<PromptSnapshot> = {}): PromptSnapshot {
  return {
    sources: [source("golden_ratio_persona", "<golden_ratio_persona>\nPERSONA\n</golden_ratio_persona>", { kind: "extension" })],
    defaultPrompt: "complete native prompt",
    variables: {},
    cwd: "/workspace", model: "fixture-model", provider: "fixture-provider", contextWindow: 100_000,
    tools: ["read", "bash"], files: [], skills: [],
    capturedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

test("highlighting repeated unclosed tags stays linear and escaped", () => {
  const text = "<a ".repeat(20_000);
  const started = performance.now();
  const rendered = highlight(text);
  const elapsed = performance.now() - started;
  assert.equal(rendered, escapeHtml(text));
  assert.ok(elapsed < 1000, `highlight took ${elapsed.toFixed(1)}ms`);
});

test("hand-written persona capability text is not rewritten as a generated suffix", () => {
  const wrapped = "<golden_ratio_persona>\nPERSONA\n\nallowed tools: fake.\n</golden_ratio_persona>";
  const unwrapped = "PERSONA\n\nallowed tools: fake.";
  const current = snapshot({
    sources: [source("golden_ratio_persona", wrapped, { kind: "extension" })],
    defaultPrompt: wrapped,
    tools: ["read", "bash"],
  });
  assert.equal(compose(profile({ disabledTools: ["bash"] }), current).prompt, wrapped);
  const raw = snapshot({
    sources: [source("golden_ratio_persona", unwrapped, { kind: "extension" })],
    defaultPrompt: unwrapped,
    tools: ["read", "bash"],
  });
  assert.equal(compose(profile({ disabledTools: ["bash"] }), raw).prompt, unwrapped);
});

test("stripped snapshot tools still filter canonical persona capabilities against disabled tools", () => {
  const persona = "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read, bash, delegate.\nbash accepts only these vetted commands: echo, ls.\n</golden_ratio_persona>";
  const expected = "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read.\n</golden_ratio_persona>";
  const current = snapshot({
    sources: [source("golden_ratio_persona", persona, { kind: "extension" })],
    defaultPrompt: persona,
    tools: ["read"],
  });
  const active = profile({ disabledTools: ["bash", "delegate"] });
  const composed = compose(active, current);
  assert.deepEqual(composed.tools, ["read"]);
  assert.equal(composed.prompt, expected);
  const interpolated = compose(profile({ mode: "raw", raw: "{{pi}}", blocks: [], interpolate: true, disabledTools: ["bash", "delegate"] }), current);
  assert.equal(interpolated.prompt, expected);
  const handWritten = snapshot({
    sources: [source("golden_ratio_persona", "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read, bash, delegate\n</golden_ratio_persona>", { kind: "extension" })],
    defaultPrompt: "<golden_ratio_persona>\nPERSONA\n\nallowed tools: read, bash, delegate\n</golden_ratio_persona>",
    tools: ["read"],
  });
  assert.equal(compose(active, handWritten).prompt, handWritten.defaultPrompt);
});
