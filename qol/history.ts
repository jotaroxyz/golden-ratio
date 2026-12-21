import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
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
  let fd: number | undefined;
  let dirReady = false;
  const closeJournal = () => {
    if (fd === undefined) return;
    const openFd = fd;
    fd = undefined;
    try {
      closeSync(openFd);
    } catch {}
  };
  const appendJournal = (entry: string) => {
    if (!dirReady) {
      mkdirSync(dirname(path), { recursive: true });
      dirReady = true;
    }
    fd ??= openSync(path, "a", 0o600);
    // one append preserves other processes' entries; the leading newline isolates a torn tail.
    writeSync(fd, `\n${JSON.stringify(entry)}`);
  };
  const state = { saved: history.at(-1), seeded: new WeakSet<CustomEditor>(), reported: false };

  const uninstall = patchEditorHistory({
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
        appendJournal(trimmed);
        state.saved = trimmed;
      } catch (error) {
        closeJournal();
        dirReady = false;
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
      if (!state.seeded.has(editor) && navigatesHistory(editor, data)) {
        state.seeded.add(editor);
        for (const text of history) original.addToHistory(text);
      }
      original.handleInput(data);
    },
  });
  return () => {
    try {
      uninstall();
    } finally {
      closeJournal();
    }
  };
}

interface KeyMatcher {
  matches(data: string, binding: string): boolean;
}

function navigatesHistory(editor: CustomEditor, data: string): boolean {
  const keybindings = (editor as unknown as { keybindings?: KeyMatcher }).keybindings;
  if (!keybindings) return data === "\x1b[A" || data === "\x1b[B";
  return keybindings.matches(data, "tui.editor.historyPrevious")
    || keybindings.matches(data, "tui.editor.historyNext")
    || keybindings.matches(data, "tui.editor.cursorUp")
    || keybindings.matches(data, "tui.editor.cursorDown");
}
