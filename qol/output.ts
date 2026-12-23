import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { createTerminalStripper } from "../tui/text.ts";

export const SHELL_OUTPUT_IDLE_MS = 50;

/** Split streamed text into lines, optionally treating carriage returns as terminal overwrites. */
function createLineStream(
  carriageReturns: boolean,
  complete: (out: string[], line: string, terminated: boolean) => void,
) {
  const state = { current: "", pendingCR: false, overwritten: false };
  const append = (text: string) => {
    if (state.pendingCR) {
      // A carriage return followed by text overwrites the current line.
      state.current = text;
      state.pendingCR = false;
    } else {
      state.current += text;
    }
  };
  const reset = () => {
    state.current = "";
    state.pendingCR = false;
    state.overwritten = false;
  };
  const flush = (): string => {
    const out: string[] = [];
    if (state.current !== "" || state.pendingCR) complete(out, state.current, false);
    reset();
    return out.join("");
  };
  return {
    push(text: string): string {
      const out: string[] = [];
      let index = 0;
      while (index < text.length) {
        const newline = text.indexOf("\n", index);
        const carriage = carriageReturns ? text.indexOf("\r", index) : -1;
        if (carriage !== -1 && (newline === -1 || carriage < newline)) {
          const span = text.slice(index, carriage);
          if (span) append(span);
          if (state.pendingCR) state.current = "";
          state.pendingCR = true;
          state.overwritten = true;
          index = carriage + 1;
        } else if (newline !== -1) {
          const span = text.slice(index, newline);
          if (span) append(span);
          complete(out, state.current, true);
          reset();
          index = newline + 1;
        } else {
          append(text.slice(index));
          break;
        }
      }
      return out.join("");
    },
    /** Release an unterminated line only when later carriage returns cannot still overwrite it. */
    idle(shouldRetain?: (line: string) => boolean): string {
      if (state.overwritten) return "";
      if (shouldRetain !== undefined && (state.current !== "" || state.pendingCR) && shouldRetain(state.current)) return "";
      return flush();
    },
    flush,
  };
}

// Collapse progress updates in shell output the way a terminal would show them: every character
// before a carriage return on a line is overwritten, and runs of look-alike progress lines keep
// only their final state.
const PROGRESS = /\d+(?:[.,]\d+)?\s*%|(?<![\d/])\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?(?![\d/])|[█▓▒░▏▎▍▌▋▊▉]{2,}|\[[=#> .-]{3,}\]|[\u2800-\u28FF]|\d+(?:\.\d+)?\s*(?:[kKMGT]i?B|B)\b/;
const TOKEN_NORMALIZE = /([█▓▒░▏▎▍▌▋▊▉]+)|([\u2800-\u28FF]+)|([=#>-]{3,})|((?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?)|(\s+)/g;
const NORMALIZE =
  /(\[[^[\]]*\])|([█▓▒░▏▎▍▌▋▊▉]+)|([\u2800-\u28FF]+)|([=#>-]{3,})|((?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?)|(\s+)/g;

function normalizeBracket(bracket: string): string {
  const inner = bracket.slice(1, -1).replace(TOKEN_NORMALIZE, (
    _match: string,
    _block: string | undefined,
    _braille: string | undefined,
    _markers: string | undefined,
    _number: string | undefined,
    space: string | undefined,
  ) => space !== undefined ? " " : "#");
  return /^[\s#=#>.-]*$/.test(inner) ? "[#]" : `[${inner}]`;
}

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
      ? trimmed.replace(NORMALIZE, (
        _match: string,
        bracket: string | undefined,
        _block: string | undefined,
        _braille: string | undefined,
        _markers: string | undefined,
        _number: string | undefined,
        space: string | undefined,
      ) => bracket !== undefined ? normalizeBracket(bracket) : space !== undefined ? " " : "#").trim()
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
  const idle = () => {
    const emitted = stream.idle((line) => PROGRESS.test(line.trim()));
    const out: string[] = [emitted];
    flushHeld(out);
    return out.join("");
  };
  return {
    push: (text: string) => stream.push(text),
    idle,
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
    const blank = line.trim() === "";
    if (!blank && held.text === line) {
      held.count++;
      held.terminated = terminated;
      return;
    }
    emitHeld(out);
    if (blank) out.push(terminated ? `${line}\n` : line);
    else Object.assign(held, { text: line, count: 1, terminated });
  });
  const flush = () => {
    const emitted = stream.flush();
    const out: string[] = [emitted];
    emitHeld(out);
    return out.join("");
  };
  const idle = () => {
    const emitted = stream.idle();
    const out: string[] = [emitted];
    emitHeld(out);
    return out.join("");
  };
  return {
    push: (text: string) => stream.push(text),
    idle,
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
    if (idleTimer) clearTimeout(idleTimer);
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
