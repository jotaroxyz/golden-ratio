import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalStripper } from "../tui/text.ts";

function clean(text: string, chunkSize = 0): string {
  const stripper = createTerminalStripper();
  if (!chunkSize) return stripper.push(text) + stripper.flush();
  let out = "";
  for (let index = 0; index < text.length; index += chunkSize) {
    out += stripper.push(text.slice(index, index + chunkSize));
  }
  return out + stripper.flush();
}

// Every case is checked whole and split at every chunk size: escape state must survive chunks.
function expect(input: string, output: string): void {
  for (const size of [0, 1, 2, 3, 5, 17]) {
    assert.equal(clean(input, size), output, `chunk size ${size}: ${JSON.stringify(input)}`);
  }
}

test("CSI colors and cursor sequences are stripped", () => {
  expect("\x1b[31mred\x1b[0m\n", "red\n");
  expect("a\x1b[2K\x1b[1;32mb\x1b[0m", "ab");
  expect("\x1b[?25lhidden\x1b[?25h", "hidden");
});

test("OSC sequences terminate on BEL or ST", () => {
  expect("\x1b]0;window title\x07visible\n", "visible\n");
  expect("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\n", "link\n");
  expect("\x1b]1337;File=inline=1:abc\x07done\n", "done\n");
  expect("\x1b]0;a\x1bb\x07ok", "ok");
});

test("DCS, PM, APC, and SOS strings are stripped through ST", () => {
  expect("\x1bPq#0;2;0;0;0#1~~\x1b\\after\n", "after\n");
  expect("\x1b_payload\x1b\\after\n", "after\n");
  expect("\x1b^secret\x1b\\ok\n", "ok\n");
  expect("\x1bXignored\x1b\\ok\n", "ok\n");
});

test("two-byte and intermediate ESC sequences are stripped", () => {
  expect("\x1b(Bplain\x1b)0x", "plainx");
  expect("\x1b7restore\x1b8", "restore");
});

test("control characters are removed but tabs, newlines, and carriage returns survive", () => {
  expect("\x00a\x08b\tc\n\rd\x7fe\x0bf\x0cg\x1fh\uFFF9i\uFFFAb\uFFFBj", "ab\tc\n\rdefghibj");
  expect("Download 10%\rDownload 100%\n", "Download 10%\rDownload 100%\n");
});

test("aborted or unterminated escapes do not swallow following text", () => {
  expect("abc\x1b[31", "abc");
  expect("abc\x1b]0;title", "abc");
  expect("abc\x1bPq#0", "abc");
  expect("abc\x1b", "abc");
  expect("line1\x1b[31\nline2\n", "line1\nline2\n");
  expect("x\x1b\ny", "x\ny");
  expect("a\x1b[31\x07b", "ab");
});

test("C1 controls, bidi overrides, and line separators follow the shared terminal sanitizer", () => {
  expect("\u009b31mred\u009b0m\n", "red\n");
  expect("\u009d0;window title\u009cvisible\n", "visible\n");
  expect("\u0085\u0090hidden\u009cok", "ok");
  expect("a\u202e\u2066b\u2069\u202cc", "abc");
  expect("a\u2028b\u2029c", "a\nb\nc");
  expect("\uFFF9annotated\uFFFA\uFFFB", "annotated");
});

test("flush is final and an empty input stays empty", () => {
  const stripper = createTerminalStripper();
  assert.equal(stripper.push(""), "");
  assert.equal(stripper.flush(), "");
  assert.equal(stripper.flush(), "");
});
