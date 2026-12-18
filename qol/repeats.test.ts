import assert from "node:assert/strict";
import { test } from "node:test";
import { createRepeatFolder } from "./repeats.ts";

function fold(text: string, chunkSize = 0): string {
  const folder = createRepeatFolder();
  if (!chunkSize) return folder.push(text) + folder.flush();
  let out = "";
  for (let index = 0; index < text.length; index += chunkSize) {
    out += folder.push(text.slice(index, index + chunkSize));
  }
  return out + folder.flush();
}

function expect(input: string, output: string): void {
  for (const size of [0, 1, 2, 3, 5, 17]) {
    assert.equal(fold(input, size), output, `chunk size ${size}: ${JSON.stringify(input)}`);
  }
}

test("consecutive identical non-empty lines fold into one [Nx] line", () => {
  expect("warning: disk\nwarning: disk\nwarning: disk\n", "[3x] warning: disk\n");
  expect("a\na\nb\n", "[2x] a\nb\n");
  expect("a\na", "[2x] a");
  expect("a\na\n", "[2x] a\n");
  expect(" a\n a\n", "[2x]  a\n");
});

test("single lines and distinct lines pass through unchanged", () => {
  expect("only once\n", "only once\n");
  expect("a\nb\nc\n", "a\nb\nc\n");
  expect("a\nb", "a\nb");
  expect("", "");
});

test("blank and whitespace-only lines pass untouched and end a run", () => {
  expect("a\n\n a \na\n", "a\n\n a \na\n");
  expect("a\na\n\n", "[2x] a\n\n");
  expect("\n\n\n", "\n\n\n");
  expect("x\nx\n\nx\n", "[2x] x\n\nx\n");
});

test("flush is final and an empty input stays empty", () => {
  const folder = createRepeatFolder();
  assert.equal(folder.push(""), "");
  assert.equal(folder.flush(), "");
  assert.equal(folder.flush(), "");
});
