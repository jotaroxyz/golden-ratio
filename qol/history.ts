import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { InteractiveMode, type CustomEditor } from "@earendil-works/pi-coding-agent";
import { patchEditorHistory } from "../host.ts";

const HISTORY_LIMIT = 100;
const READ_CHUNK_BYTES = 256 * 1024;

interface HistoryRegistry {
  adapters: HistoryAdapter[];
  owners: WeakMap<CustomEditor, HistoryAdapter>;
  uninstallEditorPatch?: () => void;
  hydrationDepth: number;
  seedingDepth: number;
  hydrationRefs: number;
  hydrationRestore?: () => void;
}

const REGISTRY_KEY = Symbol.for("@golden-ratio/qol/history-registry");
const globalStore = globalThis as unknown as Record<symbol, HistoryRegistry | undefined>;
const registry = globalStore[REGISTRY_KEY] ?? (globalStore[REGISTRY_KEY] = {
  adapters: [],
  owners: new WeakMap<CustomEditor, HistoryAdapter>(),
  hydrationDepth: 0,
  seedingDepth: 0,
  hydrationRefs: 0,
});

/** Suppress journaling while the host replays session history into the editor. */
function retainHydrationBoundary(): () => void {
  if (registry.hydrationRestore === undefined) {
    const prototype = InteractiveMode.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries");
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function" || !descriptor.writable) {
      throw new TypeError("host: InteractiveMode.renderSessionEntries is not a writable method");
    }
    const original = descriptor.value as (this: unknown, ...args: unknown[]) => unknown;
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      const options = args[1] as { populateHistory?: unknown } | undefined;
      if (!options?.populateHistory) return Reflect.apply(original, this, args);
      registry.hydrationDepth++;
      try {
        return Reflect.apply(original, this, args);
      } finally {
        registry.hydrationDepth--;
      }
    };
    Object.defineProperty(prototype, "renderSessionEntries", { ...descriptor, value: wrapper });
    registry.hydrationRestore = () => {
      const current = Object.getOwnPropertyDescriptor(prototype, "renderSessionEntries");
      if (current?.value !== wrapper) return;
      Object.defineProperty(prototype, "renderSessionEntries", descriptor);
    };
  }
  registry.hydrationRefs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    registry.hydrationRefs--;
    if (registry.hydrationRefs === 0) {
      const restore = registry.hydrationRestore;
      registry.hydrationRestore = undefined;
      restore?.();
    }
  };
}

function readAt(fd: number, length: number, position: number): Buffer {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, position + offset);
    if (read <= 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset);
}

/** Visit complete lines from the end of the file backwards until visit returns false. */
function visitLinesBackward(path: string, visit: (line: Buffer) => boolean): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (info.isDirectory()) {
      const error = new Error(`EISDIR: illegal operation on a directory, read '${path}'`) as NodeJS.ErrnoException;
      error.code = "EISDIR";
      throw error;
    }
    let position = info.size;
    let partial: Buffer = Buffer.alloc(0);
    while (true) {
      let chunk: Buffer;
      if (position > 0) {
        const length = Math.min(READ_CHUNK_BYTES, position);
        position -= length;
        chunk = readAt(fd, length, position);
      } else {
        chunk = Buffer.alloc(0);
      }
      const combined = chunk.length === 0 ? partial
        : partial.length === 0 ? chunk : Buffer.concat([chunk, partial]);
      let end = combined.length;
      while (end > 0) {
        const newline = combined.lastIndexOf(0x0a, end - 1);
        if (newline < 0) break;
        const line = combined.subarray(newline + 1, end);
        end = newline;
        if (!visit(line)) return;
      }
      if (position === 0) {
        if (end > 0) visit(combined.subarray(0, end));
        return;
      }
      partial = combined.subarray(0, end);
      if (chunk.length === 0) return;
    }
  } finally {
    closeSync(fd);
  }
}

function historyValue(line: Buffer): string | undefined {
  if (line.length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function loadHistory(path: string): string[] {
  const history: string[] = [];
  const seen = new Set<string>();
  visitLinesBackward(path, (line) => {
    const value = historyValue(line);
    if (value === undefined || seen.has(value)) return true;
    seen.add(value);
    history.push(value);
    return history.length < HISTORY_LIMIT;
  });
  history.reverse();
  return history;
}

function journalTail(path: string): string | undefined {
  let tail: string | undefined;
  visitLinesBackward(path, (line) => {
    if (line.toString("utf8").trim().length === 0) return true;
    tail = historyValue(line);
    return false;
  });
  return tail;
}

function appendJournal(path: string, entry: string): void {
  const payload = Buffer.from(`\n${JSON.stringify(entry)}`);
  let fd: number;
  try {
    fd = openSync(path, "a", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(path, "a", 0o600);
  }
  try {
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error("qol history: short journal write");
      offset += written;
    }
  } finally {
    closeSync(fd);
  }
}

interface HistoryAdapter {
  readonly path: string;
  history: string[];
  readonly seeded: WeakSet<CustomEditor>;
  readonly onError: (error: unknown) => void;
  reported: boolean;
  active: boolean;
}

function ownerFor(editor: CustomEditor): HistoryAdapter | undefined {
  const current = registry.owners.get(editor);
  if (current?.active) return current;
  const owner = registry.adapters.at(-1);
  if (owner) registry.owners.set(editor, owner);
  return owner;
}

function reportHistoryError(adapter: HistoryAdapter, error: unknown): void {
  if (adapter.reported) return;
  adapter.reported = true;
  try {
    adapter.onError(error);
  } catch {
    // A failing error reporter must not break native history.
  }
}

function recordHistory(adapter: HistoryAdapter, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const existing = adapter.history.lastIndexOf(trimmed);
  if (existing >= 0) adapter.history.splice(existing, 1);
  adapter.history.push(trimmed);
  if (adapter.history.length > HISTORY_LIMIT) adapter.history.shift();
  try {
    if (journalTail(adapter.path) === trimmed) return;
    appendJournal(adapter.path, trimmed);
  } catch (error) {
    reportHistoryError(adapter, error);
  }
}

function seedEntries(adapter: HistoryAdapter): string[] {
  try {
    adapter.history = loadHistory(adapter.path);
  } catch (error) {
    reportHistoryError(adapter, error);
  }
  return adapter.history;
}

function mergeHistory(existing: readonly string[], journal: readonly string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const value of [...existing, ...[...journal].reverse()]) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    merged.push(trimmed);
    if (merged.length === HISTORY_LIMIT) break;
  }
  return merged;
}

function editorHistory(editor: CustomEditor): string[] {
  const history = (editor as unknown as { history?: unknown }).history;
  return Array.isArray(history) ? history.filter((entry): entry is string => typeof entry === "string") : [];
}

function ensureEditorPatch(): void {
  if (registry.uninstallEditorPatch !== undefined) return;
  registry.uninstallEditorPatch = patchEditorHistory({
    addToHistory(editor, text, original) {
      original(text);
      if (registry.hydrationDepth > 0 || registry.seedingDepth > 0) return;
      const owner = ownerFor(editor);
      if (owner) recordHistory(owner, text);
    },
    handleInput(editor, data, original) {
      const owner = ownerFor(editor);
      if (owner && !owner.seeded.has(editor) && navigatesHistory(editor, data)) {
        owner.seeded.add(editor);
        const merged = mergeHistory(editorHistory(editor), seedEntries(owner));
        registry.seedingDepth++;
        try {
          for (let index = merged.length - 1; index >= 0; index--) original.addToHistory(merged[index]!);
        } finally {
          registry.seedingDepth--;
        }
      }
      original.handleInput(data);
    },
  });
}

export function installHistory(path: string, onError: (error: unknown) => void): () => void {
  const history = loadHistory(path);
  const releaseHydration = retainHydrationBoundary();
  try {
    ensureEditorPatch();
  } catch (error) {
    releaseHydration();
    throw error;
  }
  const adapter: HistoryAdapter = {
    path,
    history,
    seeded: new WeakSet<CustomEditor>(),
    onError,
    reported: false,
    active: true,
  };
  registry.adapters.push(adapter);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    adapter.active = false;
    const index = registry.adapters.indexOf(adapter);
    if (index >= 0) registry.adapters.splice(index, 1);
    try {
      if (registry.adapters.length === 0 && registry.uninstallEditorPatch !== undefined) {
        const uninstall = registry.uninstallEditorPatch;
        registry.uninstallEditorPatch = undefined;
        uninstall();
      }
    } finally {
      releaseHydration();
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
