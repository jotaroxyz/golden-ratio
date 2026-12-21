import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { createTerminalStripper } from "../tui/text.ts";

export const SHELL_OUTPUT_IDLE_MS = 50;

/** Split streamed text into lines, optionally treating carriage returns as terminal overwrites. */
function createLineStream(
  carriageReturns: boolean,
  complete: (out: string[], line: string, terminated: boolean) => void,
) {
  const state = { current: "", pendingCR: false };
  return {
    push(text: string): string {
      const out: string[] = [];
      for (const char of text) {
        if (char === "\n") {
          complete(out, state.current, true);
          state.current = "";
          state.pendingCR = false;
        } else if (carriageReturns && char === "\r") {
          if (state.pendingCR) state.current = "";
          state.pendingCR = true;
        } else if (state.pendingCR) {
          // A carriage return followed by text overwrites the current line.
          state.current = char;
          state.pendingCR = false;
        } else {
          state.current += char;
        }
      }
      return out.join("");
    },
    flush(): string {
      const out: string[] = [];
      if (state.current !== "" || state.pendingCR) complete(out, state.current, false);
      state.current = "";
      state.pendingCR = false;
      return out.join("");
    },
  };
}

// Collapse progress updates in shell output the way a terminal would show them: every character
// before a carriage return on a line is overwritten, and runs of look-alike progress lines keep
// only their final state.
const PROGRESS = /\d+(?:[.,]\d+)?\s*%|(?<![\d/])\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?(?![\d/])|[█▓▒░▏▎▍▌▋▊▉]{2,}|\[[=#> .-]{3,}\]|[\u2800-\u28FF]|\d+(?:\.\d+)?\s*(?:[kKMGT]i?B|B)\b/;
const NORMALIZE: [RegExp, string][] = [
  [/\[[=#> .-]{3,}\]/g, "[#]"],
  [/[█▓▒░▏▎▍▌▋▊▉]+/g, "#"],
  [/[\u2800-\u28FF]+/g, "#"],
  [/[=#>-]{3,}/g, "#"],
  [/(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?/g, "#"],
  [/\[[\s#=#>.-]*\]/g, "[#]"],
  [/\s+/g, " "],
];

export function createProgressCleaner() {
  const held = { line: "", signature: "", terminated: false };
  const flushHeld = (out: string[]) => {
    if (!held.signature) return;
    out.push(held.terminated ? `${held.line}\n` : held.line);
    held.signature = "";
  };
  const stream = createLineStream(true, (out, line, terminated) => {
    const trimmed = line.trim();
    /** Shape of a progress update, with changing values blanked so equivalent lines match. */
    const signature = trimmed && PROGRESS.test(trimmed)
      ? NORMALIZE.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), trimmed).trim()
      : undefined;
    if (signature === undefined) {
      flushHeld(out);
      out.push(terminated ? `${line}\n` : line);
      return;
    }
    // Identical consecutive lines are repeated logs, not advancing progress.
    if (held.signature !== signature || held.line === line) flushHeld(out);
    Object.assign(held, { line, signature, terminated });
  });
  const flush = () => {
    const emitted = stream.flush();
    const out: string[] = [emitted];
    flushHeld(out);
    return out.join("");
  };
  return {
    push: (text: string) => stream.push(text),
    idle: flush,
    flush,
  };
}

// Fold consecutive identical non-blank output lines into one `[Nx] ` line. Blank lines pass
// through unchanged and break a run.
export function createRepeatFolder() {
  const held = { text: "", count: 0, terminated: false };
  const emitHeld = (out: string[]) => {
    if (!held.text) return;
    out.push(`${held.count > 1 ? `[${held.count}x] ` : ""}${held.text}${held.terminated ? "\n" : ""}`);
    held.text = "";
  };
  const stream = createLineStream(false, (out, line, terminated) => {
    if (line.trim() !== "" && held.text === line) {
      held.count++;
      held.terminated = terminated;
      return;
    }
    emitHeld(out);
    if (line.trim() === "") out.push(terminated ? `${line}\n` : line);
    else Object.assign(held, { text: line, count: 1, terminated });
  });
  const flush = () => {
    const emitted = stream.flush();
    const out: string[] = [emitted];
    emitHeld(out);
    return out.join("");
  };
  return {
    push: (text: string) => stream.push(text),
    idle: flush,
    flush,
  };
}

/** Streaming shell output pipeline: UTF-8 decode, ANSI strip, progress cleanup, repeat folding. */
export function createShellOutput(onData: (data: Buffer) => void, options: { idleMs?: number } = {}) {
  const pipeline = {
    decoder: new TextDecoder(),
    ansi: createTerminalStripper(),
    progress: createProgressCleaner(),
    repeats: createRepeatFolder(),
  };
  const idleMs = options.idleMs ?? SHELL_OUTPUT_IDLE_MS;
  let idleTimer: NodeJS.Timeout | undefined;
  const flushIdle = () => {
    idleTimer = undefined;
    const out = pipeline.repeats.push(pipeline.progress.idle()) + pipeline.repeats.idle();
    if (out) onData(Buffer.from(out, "utf8"));
  };
  const scheduleIdle = () => {
    if (idleTimer) return;
    idleTimer = setTimeout(flushIdle, idleMs);
  };
  return {
    push: (data: Buffer | string) => {
      const text = pipeline.ansi.push(typeof data === "string" ? data : pipeline.decoder.decode(data, { stream: true }));
      const output = pipeline.repeats.push(pipeline.progress.push(text));
      if (output) onData(Buffer.from(output, "utf8"));
      scheduleIdle();
    },
    flush() {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      const text =
        pipeline.repeats.push(
          pipeline.progress.push(pipeline.ansi.push(pipeline.decoder.decode()) + pipeline.ansi.flush()) + pipeline.progress.flush(),
        ) + pipeline.repeats.flush();
      if (text) onData(Buffer.from(text, "utf8"));
    },
  };
}

/** Wrap shell operations so streaming output passes through the cleanup pipeline. */
export function withShellOutput(operations: BashOperations): BashOperations {
  return {
    async exec(command, cwd, options) {
      const output = createShellOutput(options.onData);
      try {
        return await operations.exec(command, cwd, { ...options, onData: output.push });
      } finally {
        output.flush();
      }
    },
  };
}
