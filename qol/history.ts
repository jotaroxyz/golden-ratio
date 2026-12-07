import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { CustomEditor } from "@earendil-works/pi-coding-agent";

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

  const prototype = CustomEditor.prototype;
  const addDescriptor = Object.getOwnPropertyDescriptor(prototype, "addToHistory");
  // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
  const add = prototype.addToHistory;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
  const handle = prototype.handleInput;
  const seeded = new WeakSet<CustomEditor>();
  let reported = false;

  const addToHistory: typeof add = function (this: CustomEditor, text) {
    add.call(this, text);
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
  };
  const handleInput: typeof handle = function (this: CustomEditor, data) {
    if (!seeded.has(this)) {
      seeded.add(this);
      for (const text of history) add.call(this, text);
    }
    handle.call(this, data);
  };
  prototype.addToHistory = addToHistory;
  prototype.handleInput = handleInput;

  return () => {
    if (prototype.addToHistory === addToHistory) {
      if (addDescriptor) Object.defineProperty(prototype, "addToHistory", addDescriptor);
      else Reflect.deleteProperty(prototype, "addToHistory");
    }
    if (prototype.handleInput === handleInput) prototype.handleInput = handle;
  };
}
