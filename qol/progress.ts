// Collapse progress updates in shell output the way a terminal would show them: every character
// before a carriage return on a line is overwritten, and runs of look-alike progress lines keep
// only their final state.

export interface ProgressCleaner {
  push(text: string): string;
  flush(): string;
}

const PERCENT = /\d+(?:[.,]\d+)?\s*%/;
const FRACTION = /(?<![\d/])\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?(?![\d/])/;
const BAR_GLYPHS = /[█▓▒░▏▎▍▌▋▊▉]{2,}/;
const ASCII_BAR = /\[[=#> .-]{3,}\]/;
const SPINNER = /[\u2800-\u28FF]/;
const SIZE = /\d+(?:\.\d+)?\s*(?:[kKMGT]i?B|B)\b/;
const PROGRESS = new RegExp([PERCENT, FRACTION, BAR_GLYPHS, ASCII_BAR, SPINNER, SIZE].map((pattern) => `(?:${pattern.source})`).join("|"));

const NORMALIZE_ASCII_BAR = /\[[=#> .-]{3,}\]/g;
const NORMALIZE_BAR_GLYPHS = /[█▓▒░▏▎▍▌▋▊▉]+/g;
const NORMALIZE_SPINNER = /[\u2800-\u28FF]+/g;
const NORMALIZE_RUN = /[=#>-]{3,}/g;
const NORMALIZE_NUMBER = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?/g;
const NORMALIZE_BRACKETS = /\[[\s#=#>.-]*\]/g;
const NORMALIZE_SPACE = /\s+/g;

function isProgressLine(line: string): boolean {
  return PROGRESS.test(line);
}

/** Shape of a progress update, with changing values blanked so equivalent lines match. */
function progressSignature(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || !isProgressLine(trimmed)) return undefined;
  return trimmed
    .replace(NORMALIZE_ASCII_BAR, "[#]")
    .replace(NORMALIZE_BAR_GLYPHS, "#")
    .replace(NORMALIZE_SPINNER, "#")
    .replace(NORMALIZE_RUN, "#")
    .replace(NORMALIZE_NUMBER, "#")
    .replace(NORMALIZE_BRACKETS, "[#]")
    .replace(NORMALIZE_SPACE, " ")
    .trim();
}

export function createProgressCleaner(): ProgressCleaner {
  let current = "";
  let openLine = false;
  let pendingCR = false;
  let held: { line: string; signature: string; terminated: boolean } | undefined;

  const emit = (out: string[], line: string, terminated: boolean) => {
    out.push(terminated ? `${line}\n` : line);
  };
  const flushHeld = (out: string[]) => {
    if (!held) return;
    emit(out, held.line, held.terminated);
    held = undefined;
  };
  const completeLine = (out: string[], line: string, terminated: boolean) => {
    const signature = progressSignature(line);
    if (signature === undefined) {
      flushHeld(out);
      emit(out, line, terminated);
      return;
    }
    // Identical consecutive lines are repeated logs, not advancing progress.
    if (held?.signature === signature && held.line !== line) {
      held = { line, signature, terminated };
      return;
    }
    flushHeld(out);
    held = { line, signature, terminated };
  };

  return {
    push(text: string): string {
      const out: string[] = [];
      let index = 0;
      let cr = text.indexOf("\r");
      let lf = text.indexOf("\n");
      while (index < text.length) {
        if (pendingCR) {
          pendingCR = false;
          if (text[index] === "\n") {
            completeLine(out, current, true);
            current = "";
            openLine = false;
            index++;
            continue;
          }
          // A carriage return not followed by a newline overwrites the line.
          current = "";
          openLine = false;
        }
        if (cr !== -1 && cr < index) cr = text.indexOf("\r", index);
        if (lf !== -1 && lf < index) lf = text.indexOf("\n", index);
        let next: number;
        if (cr === -1) next = lf;
        else if (lf === -1) next = cr;
        else next = Math.min(cr, lf);
        if (next === -1) {
          current += text.slice(index);
          openLine = true;
          break;
        }
        if (next > index) {
          current += text.slice(index, next);
          openLine = true;
        }
        if (text[next] === "\r") pendingCR = true;
        else {
          completeLine(out, current, true);
          current = "";
          openLine = false;
        }
        index = next + 1;
      }
      return out.join("");
    },
    flush(): string {
      const out: string[] = [];
      if (openLine || pendingCR) {
        completeLine(out, current, false);
        current = "";
        openLine = false;
        pendingCR = false;
      }
      flushHeld(out);
      return out.join("");
    },
  };
}
