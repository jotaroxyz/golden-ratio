/* eslint-disable no-control-regex -- terminal sanitization deliberately matches control bytes. */

const DISPLAY_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f\t]/g;

export interface TerminalStripper {
  push(text: string): string;
  flush(): string;
}

export interface TerminalStripperOptions {
  /** Keep C0 controls and DEL instead of stripping them (ESC still starts a sequence). */
  preserveControls?: boolean;
}

type State = "text" | "esc" | "escIntermediate" | "csi" | "osc" | "oscEsc" | "string" | "stringEsc";

function isBidi(code: number): boolean {
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

function isLineSeparator(code: number): boolean {
  return code === 0x2028 || code === 0x2029;
}

function isAnnotation(code: number): boolean {
  return code >= 0xfff9 && code <= 0xfffb;
}

function c1Introducer(code: number): State | undefined {
  if (code === 0x9b) return "csi";
  if (code === 0x9d) return "osc";
  if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) return "string";
  return undefined;
}

/**
 * Streaming terminal sanitizer shared by shell output and TUI text: strips escape/string sequences,
 * C1 controls, bidi overrides, line/paragraph separators (normalized to newlines), FFF9-FFFB
 * annotation controls, and C0/DEL (except tabs, newlines and carriage returns).
 */
export function createTerminalStripper(options: TerminalStripperOptions = {}): TerminalStripper {
  const preserveControls = options.preserveControls === true;
  let state: State = "text";

  return {
    push(text: string): string {
      let out = "";
      let index = 0;
      const length = text.length;
      while (index < length) {
        if (state === "text") {
          let end = index;
          while (end < length) {
            const code = text.charCodeAt(end);
            if (code === 0x1b) break;
            if (code < 0x20) {
              if (code === 0x09 || code === 0x0a || code === 0x0d || preserveControls) {
                end++;
                continue;
              }
              break;
            }
            if (code < 0x7f) {
              end++;
              continue;
            }
            if (code === 0x7f) {
              if (preserveControls) {
                end++;
                continue;
              }
              break;
            }
            if (code <= 0x9f || isBidi(code) || isLineSeparator(code) || isAnnotation(code)) break;
            end++;
          }
          if (end > index) {
            out += text.slice(index, end);
            index = end;
          }
          if (index >= length) break;
          const code = text.charCodeAt(index);
          if (code === 0x1b) state = "esc";
          else if (code >= 0x80 && code <= 0x9f) state = c1Introducer(code) ?? "text";
          else if (isLineSeparator(code)) out += "\n";
          else if (isBidi(code) || isAnnotation(code)) {
            // Drop invisible control characters.
          } else if (code < 0x20 || code === 0x7f) {
            if (preserveControls) out += text.charAt(index);
          } else out += text.charAt(index);
          index++;
          continue;
        }
        const code = text.charCodeAt(index++);
        switch (state) {
          case "esc":
            if (code === 0x1b) break;
            if (code === 0x5b) state = "csi";
            else if (code === 0x5d) state = "osc";
            else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) state = "string";
            else if (code >= 0x20 && code <= 0x2f) state = "escIntermediate";
            else if (code >= 0x30 && code <= 0x7e) state = "text";
            else {
              state = "text";
              index--;
            }
            break;
          case "escIntermediate":
            if (code === 0x1b) state = "esc";
            else if (code >= 0x20 && code <= 0x2f) break;
            else if (code >= 0x30 && code <= 0x7e) state = "text";
            else {
              state = "text";
              index--;
            }
            break;
          case "csi":
            if (code === 0x1b) state = "esc";
            else if (code >= 0x20 && code <= 0x3f) break;
            else if (code >= 0x40 && code <= 0x7e) state = "text";
            else {
              state = "text";
              index--;
            }
            break;
          case "osc":
            if (code === 0x07 || code === 0x9c) state = "text";
            else if (code === 0x1b) state = "oscEsc";
            break;
          case "oscEsc":
            if (code === 0x5c || code === 0x07 || code === 0x9c) state = "text";
            else if (code === 0x1b) break;
            else state = "osc";
            break;
          case "string":
            if (code === 0x9c) state = "text";
            else if (code === 0x1b) state = "stringEsc";
            break;
          case "stringEsc":
            if (code === 0x5c) state = "text";
            else if (code === 0x1b) break;
            else state = "string";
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

/** Remove terminal sequences, C1 and bidi controls, normalizing line endings while preserving tabs. */
export function stripTerminalControls(value: string): string {
  const stripper = createTerminalStripper({ preserveControls: true });
  return (stripper.push(value) + stripper.flush()).replace(/\r\n?/g, "\n");
}

/** Multi-line terminal output safe to render: controls removed, line breaks preserved. */
export function sanitizeTerminal(value: unknown, tabWidth = 3): string {
  if (typeof value !== "string") return "";
  const spaces = " ".repeat(Math.max(0, tabWidth));
  return stripTerminalControls(value).replace(DISPLAY_CONTROLS, (character) => character === "\t" ? spaces : "");
}

/** Single-row display text: controls become spaces without collapsing content spacing. */
export function terminalLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripTerminalControls(value).replace(/[\r\n\t\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

/** Compact single-line label for headers, paths and subjects. */
export function singleLine(value: unknown): string {
  return terminalLine(value).replace(/\s+/g, " ").trim();
}
