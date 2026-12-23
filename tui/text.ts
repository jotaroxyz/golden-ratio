/* eslint-disable no-control-regex -- terminal sanitization deliberately matches control bytes. */

export interface TerminalStripper {
  push(text: string): string;
  flush(): string;
}

export interface TerminalStripperOptions {
  /** Keep C0 controls and DEL instead of stripping them (ESC still starts a sequence). */
  preserveControls?: boolean;
}

type State = "text" | "esc" | "escIntermediate" | "csi" | "osc" | "oscEsc" | "string" | "stringEsc";

const PLAIN_TEXT = /(?:[\t\n\r\x20-\x7e]|[^\x00-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029\ufff9-\ufffb])+/y;
const PLAIN_TEXT_WITH_CONTROLS = /[^\x1b\x80-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029\ufff9-\ufffb]+/y;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * Streaming terminal sanitizer shared by shell output and TUI text: strips escape/string sequences,
 * C1 controls, bidi overrides, line/paragraph separators (normalized to newlines), FFF9-FFFB
 * annotation controls, and C0/DEL (except tabs, newlines and carriage returns).
 */
export function createTerminalStripper(options: TerminalStripperOptions = {}): TerminalStripper {
  // Drop invisible control characters.
  const plain = options.preserveControls === true ? PLAIN_TEXT_WITH_CONTROLS : PLAIN_TEXT;
  let state: State = "text";

  return {
    push(text: string): string {
      let out = "";
      for (let index = 0; index < text.length;) {
        if (state === "text") {
          plain.lastIndex = index;
          const run = plain.exec(text);
          if (run) {
            out += run[0];
            index = plain.lastIndex;
          }
          if (index >= text.length) break;
          const code = text.charCodeAt(index++);
          state = code === 0x1b ? "esc" : code === 0x9b ? "csi" : code === 0x9d ? "osc"
            : code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f ? "string" : state;
          if (code === 0x2028 || code === 0x2029) out += "\n";
          continue;
        }
        const code = text.charCodeAt(index++);
        switch (state) {
          case "esc": {
            if (code === 0x1b) continue;
            const char = text.charAt(index - 1);
            const next: State | undefined = char === "[" ? "csi"
              : char === "]" ? "osc"
              : "PX^_".includes(char) ? "string"
              : code >= 0x20 && code <= 0x2f ? "escIntermediate"
              : undefined;
            state = next ?? "text";
            if (!next && (code < 0x30 || code > 0x7e)) index--;
            break;
          }
          case "escIntermediate":
          case "csi":
            if (code === 0x1b) state = "esc";
            else if (code < 0x20 || code > (state === "escIntermediate" ? 0x2f : 0x3f)) {
              state = "text";
              if (code < 0x30 || code > 0x7e) index--;
            }
            break;
          case "osc":
          case "string":
            if (code === 0x9c || (state === "osc" && code === 0x07)) state = "text";
            else if (code === 0x1b) state = state === "osc" ? "oscEsc" : "stringEsc";
            break;
          case "oscEsc":
          case "stringEsc":
            if (code === 0x5c || (state === "oscEsc" && (code === 0x07 || code === 0x9c))) state = "text";
            else if (code !== 0x1b) state = state === "oscEsc" ? "osc" : "string";
            break;
        }
      }
      return out;
    },
    flush(): string {
      state = "text";
      return "";
    },
  };
}

const LINE_CONTROLS = /\r\n|[\x00-\x1f\x7f]/g;
const LINE_WHITESPACE = /[\x00-\x1f\x7f\s]+/g;

/** Remove terminal sequences, C1/bidi controls and C0/DEL, normalizing line endings while preserving tabs. */
export function stripTerminalControls(value: string): string {
  if (PRINTABLE_ASCII.test(value)) return value;
  const stripper = createTerminalStripper();
  return (stripper.push(value) + stripper.flush()).replace(/\r\n?/g, "\n");
}

/** Multi-line terminal output safe to render: controls removed, line breaks preserved. */
export function sanitizeTerminal(value: unknown, tabWidth = 3): string {
  if (typeof value !== "string") return "";
  if (PRINTABLE_ASCII.test(value)) return value;
  const tabs = " ".repeat(Math.max(0, tabWidth));
  const stripper = createTerminalStripper();
  return (stripper.push(value) + stripper.flush())
    .replace(/\r\n?|\t/g, (match) => match === "\t" ? tabs : "\n");
}

/** Single-row display text: controls become spaces without collapsing content spacing. */
export function terminalLine(value: unknown): string {
  if (typeof value !== "string") return "";
  if (PRINTABLE_ASCII.test(value)) return value;
  const stripper = createTerminalStripper({ preserveControls: true });
  return (stripper.push(value) + stripper.flush()).replace(LINE_CONTROLS, " ");
}

/** Compact single-line label for headers, paths and subjects. */
export function singleLine(value: unknown): string {
  if (typeof value !== "string") return "";
  if (PRINTABLE_ASCII.test(value)) return value.replace(/\s+/g, " ").trim();
  const stripper = createTerminalStripper({ preserveControls: true });
  return (stripper.push(value) + stripper.flush()).replace(LINE_WHITESPACE, " ").trim();
}
