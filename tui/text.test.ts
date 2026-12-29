import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalStripper, sanitizeTerminal, singleLine, stripTerminalControls, terminalLine } from "./text.ts";

test("stripTerminalControls removes C0/DEL, C1, bidi, strings, and normalizes line endings", () => {
  assert.equal(stripTerminalControls("a\r\nb\rc\td"), "a\nb\nc\td");
  assert.equal(stripTerminalControls("\u009b31mred\u009b0m\u202e\u2066\u2028x\u2029\u009dtitle\u009c"), "red\nx\n");
  assert.equal(stripTerminalControls("\u061ca\u200e\u200f\u202eb"), "ab");
  assert.equal(stripTerminalControls("\x1b]0;title\x07ok\x1bPpayload\x1b\\"), "ok");
  assert.equal(stripTerminalControls("\x00\x07a\x08b\x0bc\x7fd\te\r\nf"), "abcd\te\nf");
});

test("display sanitizers share the same safety rules while preserving their formatting", () => {
  assert.equal(sanitizeTerminal("\u061c\u009b31mred\u009b0m\u200e\u200f\u202e\tb", 2), "red  b");
  assert.equal(sanitizeTerminal("a\x08b\x7fc\tq", 2), "abc  q");
  assert.equal(sanitizeTerminal(42), "");
  assert.equal(terminalLine("\u061c\u202etext\u200e\u200f\u2066\nnext\tcol"), "text next col");
  assert.equal(terminalLine("a\x00b\x08c\x7fd\r\ne"), "a b c d e");
  assert.equal(singleLine("  a\u061c\u00a0\u200e\u200f\u2028b  "), "a b");
});

test("display sanitizers keep input guards and non-ASCII formatting", () => {
  for (const value of [undefined, null, 42, {}, [], Symbol("text")]) {
    assert.equal(sanitizeTerminal(value), "");
    assert.equal(terminalLine(value), "");
    assert.equal(singleLine(value), "");
  }
  assert.equal(stripTerminalControls("héllo\r\nworld\r"), "héllo\nworld\n");
  assert.equal(sanitizeTerminal("héllo\tworld", 2), "héllo  world");
  assert.equal(terminalLine("héllo\x00\tworld\r\nnext"), "héllo  world next");
  assert.equal(singleLine("  héllo\u202e\tworld  "), "héllo world");
});

test("shared stripper can preserve C0 controls for wrappers that format them", () => {
  const stripper = createTerminalStripper({ preserveControls: true });
  assert.equal(stripper.push("a\x08b\x1b[31mc"), "a\x08bc");
  assert.equal(stripper.flush(), "");
});
