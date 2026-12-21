import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import { patchEditorHistory } from "../host.ts";

const HISTORY_LIMIT = 100;
const HISTORY_TAIL_BYTES = 256 * 1024;

function readHistoryPrefix(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= HISTORY_TAIL_BYTES) {
      const buffer = Buffer.alloc(size);
      const read = readSync(fd, buffer, 0, size, 0);
      return buffer.toString("utf8", 0, read);
    }
    const buffer = Buffer.alloc(HISTORY_TAIL_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    if (read <= 0) return "";
    const newline = buffer.subarray(0, read).indexOf(0x0a);
    return newline < 0 ? "" : buffer.toString("utf8", newline + 1, read);
  } finally {
    closeSync(fd);
  }
}

export function installHistory(path: string, onError: (error: unknown) => void): () => void {
  const history: string[] = [];
  const remember = (text: string) => {
    const index = history.indexOf(text);
    if (index !== -1) history.splice(index, 1);
    history.push(text);
    // match the native editor's navigation bound; the journal keeps every entry.
    if (history.length > HISTORY_LIMIT) history.shift();
  };
  let saved = "";
  let savedFound = false;
  const contents = readHistoryPrefix(path) ?? "";
  if (contents) {
    const lines = contents.split("\n");
    const seen = new Set<string>();
    for (let index = lines.length - 1; index >= 0 && history.length < HISTORY_LIMIT; index--) {
      let value: unknown;
      try { value = JSON.parse(lines[index] ?? ""); } catch { continue; }
      if (typeof value !== "string" || !value.trim()) continue;
      const trimmed = value.trim();
      if (!savedFound) {
        saved = trimmed;
        savedFound = true;
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      history.push(trimmed);
    }
    history.reverse();
  }

  const seeded = new WeakSet<CustomEditor>();
  const directory = dirname(path);
  let directoryReady = false;
  let reported = false;

  return patchEditorHistory({
    addToHistory(_editor, text, original) {
      original(text);
      const trimmed = text.trim();
      if (!trimmed) return;
      remember(trimmed);
      if (trimmed === saved) return;
      try {
        if (!directoryReady) {
          mkdirSync(directory, { recursive: true });
          directoryReady = true;
        }
        // one append preserves other processes' entries; the leading newline isolates a torn tail.
        appendFileSync(path, `\n${JSON.stringify(trimmed)}`, { mode: 0o600 });
        saved = trimmed;
      } catch (error) {
        directoryReady = false;
        if (!reported) {
          reported = true;
          try { onError(error); } catch {}
        }
      }
    },
    handleInput(editor, data, original) {
      if (!seeded.has(editor)) {
        seeded.add(editor);
        for (const text of history) original.addToHistory(text);
      }
      original.handleInput(data);
    },
  });
}
