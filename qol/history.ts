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
    const length = Math.min(size, HISTORY_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8", 0, read);
    const newline = text.indexOf("\n");
    return size === length ? text : newline < 0 ? "" : text.slice(newline + 1);
  } finally {
    closeSync(fd);
  }
}

export function installHistory(path: string, onError: (error: unknown) => void): () => void {
  const history: string[] = [];
  for (const line of (readHistoryPrefix(path) ?? "").split("\n").reverse()) {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "string" && value.trim() && !history.includes(value.trim())) {
        history.push(value.trim());
        if (history.length === HISTORY_LIMIT) break;
      }
    } catch {}
  }
  history.reverse();
  const state = { saved: history.at(-1), seeded: new WeakSet<CustomEditor>(), reported: false };

  return patchEditorHistory({
    addToHistory(_editor, text, original) {
      original(text);
      const trimmed = text.trim();
      if (!trimmed) return;
      if (history.includes(trimmed)) history.splice(history.indexOf(trimmed), 1);
      history.push(trimmed);
      // match the native editor's navigation bound; the journal keeps every entry.
      if (history.length > HISTORY_LIMIT) history.shift();
      if (trimmed === state.saved) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        // one append preserves other processes' entries; the leading newline isolates a torn tail.
        appendFileSync(path, `\n${JSON.stringify(trimmed)}`, { mode: 0o600 });
        state.saved = trimmed;
      } catch (error) {
        if (!state.reported) {
          state.reported = true;
          try {
            onError(error);
          } catch {
            // A failing error reporter must not break native history.
          }
        }
      }
    },
    handleInput(editor, data, original) {
      if (!state.seeded.has(editor)) {
        state.seeded.add(editor);
        for (const text of history) original.addToHistory(text);
      }
      original.handleInput(data);
    },
  });
}
