import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import { patchEditorHistory } from "../host.ts";

export function installHistory(path: string, onError: (error: unknown) => void): () => void {
  const history: string[] = [];
  const remember = (text: string) => {
    const index = history.indexOf(text);
    if (index !== -1) history.splice(index, 1);
    history.push(text);
    // match the native editor's navigation bound; the journal keeps every entry.
    if (history.length > 100) history.shift();
  };
  let saved = "";
  let contents = "";
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const line of contents.split("\n")) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (typeof value !== "string" || !value.trim()) continue;
    saved = value.trim();
    remember(saved);
  }

  const seeded = new WeakSet<CustomEditor>();
  let reported = false;

  return patchEditorHistory({
    addToHistory(_editor, text, original) {
      original(text);
      const trimmed = text.trim();
      if (!trimmed) return;
      remember(trimmed);
      if (trimmed === saved) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        // one append preserves other processes' entries; the leading newline isolates a torn tail.
        appendFileSync(path, `\n${JSON.stringify(trimmed)}`, { mode: 0o600 });
        saved = trimmed;
      } catch (error) {
        if (!reported) {
          reported = true;
          onError(error);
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
