/* eslint-disable no-control-regex -- terminal sanitization deliberately matches control bytes. */

const C1 = /[\u0080-\u009f]/g;
const BIDI = /[\u202a-\u202e\u2066-\u2069]/g;
const LINE_SEPARATORS = /[\u2028\u2029]/g;
const STRINGS = /\x1b[\]P^_X][\s\S]*?(?:\x07|\x1b\\|$)/g;
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]?/g;
const ESCAPE = /\x1b[ -/]*[@-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Remove terminal sequences, C1 and bidi controls, normalizing line endings while preserving tabs. */
export function stripTerminalControls(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    // normalize c1 sequences before removing complete or streaming terminal controls.
    .replace(C1, (char) => `\x1b${String.fromCharCode(char.charCodeAt(0) - 0x40)}`)
    .replace(STRINGS, "")
    .replace(CSI, "")
    .replace(ESCAPE, "")
    .replace(BIDI, "")
    .replace(LINE_SEPARATORS, "\n");
}

/** Multi-line terminal output safe to render: controls removed, line breaks preserved. */
export function sanitizeTerminal(value: unknown, tabWidth = 3): string {
  if (typeof value !== "string") return "";
  return stripTerminalControls(value)
    .replace(CONTROLS, "")
    .replace(/\t/g, " ".repeat(Math.max(0, tabWidth)));
}

/** Single-row display text: controls become spaces without collapsing content spacing. */
export function terminalLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripTerminalControls(value).replace(/[\r\n\t\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

/** Compact single-line label for headers, paths and subjects. */
export function singleLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripTerminalControls(value)
    .replace(CONTROLS, " ")
    .replace(/\s+/g, " ")
    .trim();
}
