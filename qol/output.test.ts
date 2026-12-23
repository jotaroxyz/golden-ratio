import assert from "node:assert/strict";
import { test } from "node:test";
import { createShellOutput } from "./output.ts";

function run(text: string, chunkSize = 0): string {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); });
  const bytes = Buffer.from(text, "utf8");
  if (!chunkSize) {
    stream.push(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += chunkSize) {
      stream.push(bytes.subarray(index, index + chunkSize));
    }
  }
  stream.flush();
  return output;
}

function expect(input: string, output: string): void {
  for (const size of [0, 1, 2, 3, 5, 17]) {
    assert.equal(run(input, size), output, `chunk size ${size}: ${JSON.stringify(input)}`);
  }
}

test("shell output strips ANSI, collapses progress, and folds repeated lines in order", () => {
  const input = "\x1b[32mDownloading 10%\rDownloading 100%\x1b[0m\n\x1b[31mWARN\x1b[0m\nWARN\n\nWARN\n";
  expect(input, "Downloading 100%\n[2x] WARN\n\nWARN\n");
});

test("multibyte UTF-8 and escape sequences survive buffer chunk boundaries", () => {
  expect("café\ncafé\n", "[2x] café\n");
  expect("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\nlink\n", "[2x] link\n");
});

test("flush keeps final unterminated content and drops unterminated escapes", () => {
  expect("data\x1b[31", "data");
  expect("WARN\nWARN", "[2x] WARN");
  expect("WARN\nWARN\n", "[2x] WARN\n");
});

test("streaming emits partial cleaned output before flush", () => {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); });
  stream.push(Buffer.from("Downloading 10%\rDownloading 50%\r\x1b[32mDone\x1b[0m\nWARN\n"));
  assert.equal(output, "Done\n");
  stream.push(Buffer.from("WARN\n"));
  assert.equal(output, "Done\n", "the final line run is held until it ends");
  stream.push(Buffer.from("other\n"));
  assert.equal(output, "Done\n[2x] WARN\n");
  stream.flush();
  assert.equal(output, "Done\n[2x] WARN\nother\n");
});

test("idle flush releases incomplete and held lines without waiting for command completion", async () => {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); }, { idleMs: 15 });
  const waitFor = async (expected: string) => {
    const deadline = Date.now() + 1000;
    while (output !== expected) {
      if (Date.now() > deadline) assert.equal(output, expected);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
  };
  stream.push("partial");
  await waitFor("partial");
  output = "";
  stream.push("Downloading 10%\n");
  await waitFor("Downloading 10%\n");
  output = "";
  stream.push("WARN\nWARN\n");
  await waitFor("[2x] WARN\n");
  stream.flush();
  assert.equal(output, "[2x] WARN\n");
});


test("idle flush never finalizes a carriage-return progress line", async () => {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); }, { idleMs: 15 });
  stream.push("Downloading 10%\r");
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(output, "");
  stream.push("Downloading 100%\n");
  stream.flush();
  assert.equal(output, "Downloading 100%\n");
});

test("the idle timer debounces an active progress stream", async () => {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); }, { idleMs: 20 });
  stream.push("Downloading 10%\r");
  await new Promise((resolve) => { setTimeout(resolve, 12); });
  stream.push("Downloading 50%\r");
  await new Promise((resolve) => { setTimeout(resolve, 12); });
  stream.push("Downloading 100%\nDone\n");
  await new Promise((resolve) => { setTimeout(resolve, 40); });
  assert.equal(output, "Downloading 100%\nDone\n");
  stream.flush();
  assert.equal(output, "Downloading 100%\nDone\n");
});

test("idle retains an unterminated progress line until the carriage-return update arrives", async () => {
  let output = "";
  const stream = createShellOutput((data) => { output += data.toString("utf8"); }, { idleMs: 15 });
  stream.push("Downloading 10%");
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(output, "", "an unterminated progress line stays open across idle");
  stream.push("\rDownloading 100%\n");
  stream.flush();
  assert.equal(output, "Downloading 100%\n");

  let final = "";
  const pending = createShellOutput((data) => { final += data.toString("utf8"); }, { idleMs: 15 });
  pending.push("Downloading 10%");
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(final, "");
  pending.flush();
  assert.equal(final, "Downloading 10%", "the final flush releases the retained line");
});
