import assert from "node:assert/strict";
import { test } from "node:test";
import { createProgressCleaner } from "./progress.ts";

function clean(text: string, chunkSize = 0): string {
  const cleaner = createProgressCleaner();
  if (!chunkSize) return cleaner.push(text) + cleaner.flush();
  let out = "";
  for (let index = 0; index < text.length; index += chunkSize) {
    out += cleaner.push(text.slice(index, index + chunkSize));
  }
  return out + cleaner.flush();
}

// Every case is checked whole and split at every chunk size: line and CRLF state must survive chunks.
function expect(input: string, output: string): void {
  for (const size of [0, 1, 2, 3, 5, 17]) {
    assert.equal(clean(input, size), output, `chunk size ${size}: ${JSON.stringify(input)}`);
  }
}

test("carriage-return progress updates collapse to the final visible state", () => {
  expect("Downloading 10%\rDownloading 20%\rDownloading 30%\n", "Downloading 30%\n");
  expect("a\r\nb\r\n", "a\nb\n");
  expect("scanning\r\x1b[Kdone\nnext\n", "\x1b[Kdone\nnext\n");
  // a trailing lone carriage return leaves the text written before it visible
  expect("progress 50%\r", "progress 50%");
  expect("a\rx\n", "x\n");
  expect("a\r\n", "a\n");
});

test("consecutive progress lines with the same shape keep only their final update", () => {
  expect("Downloading 10%\nDownloading 20%\nDownloading 100%\n", "Downloading 100%\n");
  expect("Downloading 10%\nDownloading 20%\nDone\n", "Downloading 20%\nDone\n");
  expect("Downloading 10%\nDownloading 20%", "Downloading 20%");
  expect("Downloading 1.2 MB\nDownloading 3.4 MB\n", "Downloading 3.4 MB\n");
  expect("⠋ resolving\n⠙ resolving\n⠹ resolving\n", "⠹ resolving\n");
  expect("[██████  ] 60%\n[████████] 100%\n", "[████████] 100%\n");
  expect("[===>   ] 10%\n[======>] 20%\n", "[======>] 20%\n");
  expect("Step 1/3\nStep 2/3\nStep 3/3\n", "Step 3/3\n");
  expect("Downloading 10%\nDownloading 20%\n\nDone\n", "Downloading 20%\n\nDone\n");
});

test("informative lines are never folded into a progress run", () => {
  // different progress templates
  expect("Downloading 10%\nExtracting 20%\n", "Downloading 10%\nExtracting 20%\n");
  // plain numbers are not progress markers
  expect("Processed 10 records\nProcessed 20 records\n", "Processed 10 records\nProcessed 20 records\n");
  expect("line 1\nline 2\n", "line 1\nline 2\n");
  // repeated identical lines are logs, not advancing progress
  expect("Downloading 10%\nDownloading 10%\n", "Downloading 10%\nDownloading 10%\n");
  expect("2024/05/10 ERROR disk full\n2024/05/10 ERROR disk full\n", "2024/05/10 ERROR disk full\n2024/05/10 ERROR disk full\n");
  // date-like fractions do not mark a line as progress
  expect("2024/05/10 ERROR a\n2024/05/11 ERROR b\n", "2024/05/10 ERROR a\n2024/05/11 ERROR b\n");
  // a warning between updates resets the run
  expect(
    "Downloading 10%\nDownloading 20%\nWARNING: disk full\nDownloading 30%\n",
    "Downloading 20%\nWARNING: disk full\nDownloading 30%\n",
  );
});

test("flush is final and an empty input stays empty", () => {
  const cleaner = createProgressCleaner();
  assert.equal(cleaner.push(""), "");
  assert.equal(cleaner.flush(), "");
  assert.equal(cleaner.flush(), "");
});
