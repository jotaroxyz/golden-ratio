export interface ShellEditSummary {
  path?: string;
  added?: number;
  removed?: number;
}

function lineCount(text: string): number {
  let lines = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      lines++;
      if (text.charCodeAt(index + 1) === 10) index++;
    } else if (code === 10) {
      lines++;
    }
  }
  if (text.length > 0) {
    const last = text.charCodeAt(text.length - 1);
    if (last !== 13 && last !== 10) lines++;
  }
  return lines;
}

const IGNORED_STDOUT_TARGETS = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/tty",
]);

function isIgnoredStdoutTarget(path: string): boolean {
  if (IGNORED_STDOUT_TARGETS.has(path)) return true;
  return /^\/dev\/fd\/\d+$/.test(path) || /^\/proc\/self\/fd\/\d+$/.test(path);
}

function count(summary: ShellEditSummary, key: "added" | "removed", text: string | undefined): void {
  if (text !== undefined) summary[key] = (summary[key] ?? 0) + lineCount(text);
}

function onlyPath(values: Iterable<string | undefined>): string | undefined {
  const unique = new Set(values);
  return unique.size === 1 ? unique.values().next().value : undefined;
}

function merge(summaries: ShellEditSummary[]): ShellEditSummary | undefined {
  if (summaries.length === 0) return undefined;
  const path = onlyPath(summaries.map(({ path }) => path));
  const result: ShellEditSummary = path === undefined ? {} : { path };
  for (const summary of summaries) {
    if (summary.added !== undefined) result.added = (result.added ?? 0) + summary.added;
    if (summary.removed !== undefined) result.removed = (result.removed ?? 0) + summary.removed;
  }
  return result;
}

interface EditCount {
  added?: number;
  removed?: number;
}

function mergeCounts(...counts: (EditCount | undefined)[]): EditCount | undefined {
  let added: number | undefined;
  let removed: number | undefined;
  for (const part of counts) {
    if (!part) continue;
    if (part.added !== undefined) added = (added ?? 0) + part.added;
    if (part.removed !== undefined) removed = (removed ?? 0) + part.removed;
  }
  if (added === undefined && removed === undefined) return undefined;
  return {
    ...(added === undefined ? {} : { added }),
    ...(removed === undefined ? {} : { removed }),
  };
}

function hexDigit(code: number): number | undefined {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return undefined;
}

function readHex(text: string, start: number, maxDigits: number): { value: number; next: number } | undefined {
  let value = 0;
  let digits = 0;
  let cursor = start;
  while (cursor < text.length && digits < maxDigits) {
    const digit = hexDigit(text.charCodeAt(cursor));
    if (digit === undefined) break;
    value = value * 16 + digit;
    digits++;
    cursor++;
  }
  return digits === 0 ? undefined : { value, next: cursor };
}

function readOctal(text: string, start: number, maxDigits: number): { value: number; next: number } | undefined {
  let value = 0;
  let digits = 0;
  let cursor = start;
  while (cursor < text.length && digits < maxDigits) {
    const code = text.charCodeAt(cursor);
    if (code < 48 || code > 55) break;
    value = value * 8 + (code - 48);
    digits++;
    cursor++;
  }
  return digits === 0 ? undefined : { value, next: cursor };
}

function codePointChar(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) return undefined;
  return String.fromCodePoint(value);
}

function decodePythonString(body: string, raw: boolean, isBytes = false): string | undefined {
  if (raw) return body;
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      i++;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    if (next === "\n") { i += 2; continue; }
    if (next === "\r" && body[i + 2] === "\n") { i += 3; continue; }
    const simple: Record<string, string> = {
      "\\": "\\", "'": "'", "\"": "\"", a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
    };
    const mapped = simple[next];
    if (mapped !== undefined) { out += mapped; i += 2; continue; }
    if (next === "x") {
      const hex = readHex(body, i + 2, 2);
      if (!hex || hex.next !== i + 4) return undefined;
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next === "u" || next === "U") {
      if (isBytes) return undefined;
      const digits = next === "u" ? 4 : 8;
      const start = i + 2;
      if (body.length < start + digits) return undefined;
      let value = 0;
      for (let k = 0; k < digits; k++) {
        const digit = hexDigit(body.charCodeAt(start + k));
        if (digit === undefined) return undefined;
        value = value * 16 + digit;
      }
      const decoded = codePointChar(value);
      if (decoded === undefined) return undefined;
      out += decoded;
      i = start + digits;
      continue;
    }
    if (next === "N") {
      if (body[i + 2] !== "{") return undefined;
      return undefined;
    }
    if (next >= "0" && next <= "7") {
      const octal = readOctal(body, i + 1, 3);
      if (!octal) return undefined;
      out += String.fromCharCode(octal.value);
      i = octal.next;
      continue;
    }
    out += `\\${next}`;
    i += 2;
  }
  return out;
}

function decodeJavaScriptString(body: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      i++;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    if (next === "\n") { i += 2; continue; }
    if (next === "\r") {
      i += body[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    const simple: Record<string, string> = {
      "\\": "\\", "'": "'", "\"": "\"", n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v",
    };
    const mapped = simple[next];
    if (mapped !== undefined) { out += mapped; i += 2; continue; }
    if (next === "x") {
      const hex = readHex(body, i + 2, 2);
      if (!hex || hex.next !== i + 4) return undefined;
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next === "u") {
      if (body[i + 2] === "{") {
        const hex = readHex(body, i + 3, 6);
        if (!hex || body[hex.next] !== "}") return undefined;
        const decoded = codePointChar(hex.value);
        if (decoded === undefined) return undefined;
        out += decoded;
        i = hex.next + 1;
        continue;
      }
      const hex = readHex(body, i + 2, 4);
      if (!hex || hex.next !== i + 6) return undefined;
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next >= "0" && next <= "7") {
      const following = body[i + 2];
      if (next === "0" && (following === undefined || following < "0" || following > "9")) {
        out += "\0";
        i += 2;
        continue;
      }
      const octal = readOctal(body, i + 1, 3);
      if (!octal) return undefined;
      out += String.fromCharCode(octal.value);
      i = octal.next;
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
}

function decodeShellAnsiC(body: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch !== "\\") { out += ch; i++; continue; }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    if (next === "\n") { i += 2; continue; }
    if (next === "\r" && body[i + 2] === "\n") { i += 3; continue; }
    const simple: Record<string, string> = {
      "\\": "\\", "'": "'", "\"": "\"", "?": "?", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
    };
    const mapped = simple[next];
    if (mapped !== undefined) { out += mapped; i += 2; continue; }
    if (next >= "0" && next <= "7") {
      const octal = readOctal(body, i + 1, 3);
      if (!octal) return undefined;
      out += String.fromCharCode(octal.value);
      i = octal.next;
      continue;
    }
    if (next === "x") {
      const hex = readHex(body, i + 2, 2);
      if (!hex) return undefined;
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next === "u" || next === "U") {
      const hex = readHex(body, i + 2, next === "u" ? 4 : 8);
      if (!hex) { out += `\\${next}`; i += 2; continue; }
      const decoded = codePointChar(hex.value);
      if (decoded === undefined) return undefined;
      out += decoded;
      i = hex.next;
      continue;
    }
    if (next === "c") {
      const control = body[i + 2];
      if (control === undefined) return undefined;
      out += String.fromCharCode(control.toUpperCase().charCodeAt(0) & 0x1f);
      i += 3;
      continue;
    }
    out += `\\${next}`;
    i += 2;
  }
  return out;
}

function decodeSedReplacement(text: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch !== "\\") { out += ch; i++; continue; }
    const next = text[i + 1];
    if (next === undefined) return undefined;
    if (next === "\n") { i += 2; continue; }
    if (next === "n") { out += "\n"; i += 2; continue; }
    if (next === "t") { out += "\t"; i += 2; continue; }
    if (next === "r") { out += "\r"; i += 2; continue; }
    if (next === "\\") { out += "\\"; i += 2; continue; }
    if (next === "x") {
      const hex = readHex(text, i + 2, 2);
      if (!hex) { out += "x"; i += 2; continue; }
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next === "o") {
      const octal = readOctal(text, i + 2, 3);
      if (!octal) { out += "o"; i += 2; continue; }
      out += String.fromCharCode(octal.value);
      i = octal.next;
      continue;
    }
    if (next === "d") {
      let value = 0;
      let cursor = i + 2;
      let digits = 0;
      while (cursor < text.length && digits < 3) {
        const code = text.charCodeAt(cursor);
        if (code < 48 || code > 57) break;
        value = value * 10 + (code - 48);
        digits++;
        cursor++;
      }
      if (digits === 0) { out += "d"; i += 2; continue; }
      out += String.fromCharCode(value);
      i = cursor;
      continue;
    }
    if (next === "c") {
      const control = text[i + 2];
      if (control === undefined) { out += "\\"; i += 2; continue; }
      out += String.fromCharCode(control.toUpperCase().charCodeAt(0) & 0x1f);
      i += 3;
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
}

function decodePerlReplacement(text: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch !== "\\") { out += ch; i++; continue; }
    const next = text[i + 1];
    if (next === undefined) return undefined;
    if (next === "\n") { i += 2; continue; }
    if (next === "\r" && text[i + 2] === "\n") { i += 3; continue; }
    const simple: Record<string, string> = {
      "\\": "\\", "'": "'", "\"": "\"", "/": "/", "$": "$", "@": "@", "&": "&", n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", a: "\x07", e: "\x1b",
    };
    const mapped = simple[next];
    if (mapped !== undefined) { out += mapped; i += 2; continue; }
    if (next === "x") {
      if (text[i + 2] === "{") {
        const close = text.indexOf("}", i + 3);
        if (close < 0) return undefined;
        const hex = readHex(text, i + 3, 8);
        if (!hex || hex.next !== close) { out += "\0"; i = close + 1; continue; }
        const decoded = codePointChar(hex.value);
        if (decoded === undefined) return undefined;
        out += decoded;
        i = close + 1;
        continue;
      }
      const hex = readHex(text, i + 2, 2);
      if (!hex) { out += "\0"; i += 2; continue; }
      out += String.fromCharCode(hex.value);
      i = hex.next;
      continue;
    }
    if (next === "o") {
      if (text[i + 2] !== "{") return undefined;
      const octal = readOctal(text, i + 3, 11);
      if (!octal || text[octal.next] !== "}") return undefined;
      const decoded = codePointChar(octal.value);
      if (decoded === undefined) return undefined;
      out += decoded;
      i = octal.next + 1;
      continue;
    }
    if (next >= "0" && next <= "7") {
      const octal = readOctal(text, i + 1, 3);
      if (!octal) return undefined;
      out += String.fromCharCode(octal.value);
      i = octal.next;
      continue;
    }
    if (next === "c") {
      const control = text[i + 2];
      if (control === undefined) return undefined;
      out += String.fromCharCode(control.toUpperCase().charCodeAt(0) & 0x1f);
      i += 3;
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
}

function decodePrintfEscapeAt(text: string, index: number, argument = false, echoMode = false): { text?: string; next: number; stopped?: boolean } | undefined {
  const next = text[index + 1];
  if (next === undefined) return undefined;
  if (next === "c") return argument ? { next: text.length, stopped: true } : { text: "\\c", next: index + 2 };
  const simple: Record<string, string> = {
    "\\": "\\", "'": "'", "\"": "\"", "?": "?", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  };
  const mapped = simple[next];
  if (mapped !== undefined) return { text: mapped, next: index + 2 };
  if (next === "x") {
    const hex = readHex(text, index + 2, 2);
    if (!hex) return { text: "\\x", next: index + 2 };
    return { text: String.fromCharCode(hex.value), next: hex.next };
  }
  if (next === "u" || next === "U") {
    const hex = readHex(text, index + 2, next === "u" ? 4 : 8);
    if (!hex) return { text: `\\${next}`, next: index + 2 };
    const decoded = codePointChar(hex.value);
    if (decoded === undefined) return undefined;
    return { text: decoded, next: hex.next };
  }
  if (next === "0") {
    const octal = readOctal(text, index + 2, argument ? 3 : 2);
    if (octal) return { text: String.fromCharCode(octal.value), next: octal.next };
    return { text: "\0", next: index + 2 };
  }
  if (next >= "1" && next <= "7" && !echoMode) {
    const octal = readOctal(text, index + 1, 3);
    if (octal) return { text: String.fromCharCode(octal.value), next: octal.next };
  }
  return { text: `\\${next}`, next: index + 2 };
}

function decodePrintfString(text: string, echoMode = false): { text: string; stopped: boolean } | undefined {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "\\") { out += text[i]; i++; continue; }
    const decoded = decodePrintfEscapeAt(text, i, true, echoMode);
    if (!decoded) return undefined;
    if (decoded.stopped) return { text: out, stopped: true };
    if (decoded.text !== undefined) out += decoded.text;
    i = decoded.next;
  }
  return { text: out, stopped: false };
}

function evaluatePrintf(format: string, values: string[]): string | undefined {
  let out = "";
  let argIndex = 0;
  let usedConversion = false;
  let passCount = 0;
  const maxPasses = Math.max(1, values.length + 1);
  while (passCount < maxPasses) {
    passCount++;
    let i = 0;
    let consumedConversion = false;
    let stopAll = false;
    while (i < format.length) {
      const ch = format[i] ?? "";
      if (ch === "\\") {
        const decoded = decodePrintfEscapeAt(format, i);
        if (!decoded) return undefined;
        if (decoded.stopped) { stopAll = true; break; }
        if (decoded.text !== undefined) out += decoded.text;
        i = decoded.next;
        continue;
      }
      if (ch !== "%") { out += ch; i++; continue; }
      const spec = format[i + 1];
      if (spec === "%") { out += "%"; i += 2; continue; }
      if (spec === "s" || spec === "b") {
        usedConversion = true;
        consumedConversion = true;
        const value = values[argIndex] ?? "";
        argIndex++;
        if (spec === "b") {
          const decoded = decodePrintfString(value);
          if (!decoded) return undefined;
          if (decoded.text !== "") out += decoded.text;
          if (decoded.stopped) { stopAll = true; break; }
        } else {
          out += value;
        }
        i += 2;
        continue;
      }
      return undefined;
    }
    if (stopAll) break;
    if (!usedConversion || !consumedConversion) break;
    if (argIndex >= values.length) break;
  }
  return out;
}

const SHELL_LITERAL_SPECIAL = /['"\\$`*?()[\]{}]/g;
const SHELL_LITERAL_DOUBLE_SPECIAL = /["\\$`]/g;

function shellLiteral(word: string | undefined): string | undefined {
  if (word === undefined) return undefined;
  const chunks: string[] = [];
  let index = 0;
  while (index < word.length) {
    const char = word[index] ?? "";
    if (char === "'") {
      const end = word.indexOf("'", index + 1);
      if (end < 0) return undefined;
      chunks.push(word.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (char === "$" && word[index + 1] === "'") {
      let cursor = index + 2;
      let body = "";
      let closed = false;
      while (cursor < word.length) {
        const current = word[cursor] ?? "";
        if (current === "\\") {
          const escaped = word[cursor + 1];
          if (escaped === undefined) return undefined;
          body += `\\${escaped}`;
          cursor += 2;
          continue;
        }
        if (current === "'") { closed = true; cursor++; break; }
        body += current;
        cursor++;
      }
      if (!closed) return undefined;
      const decoded = decodeShellAnsiC(body);
      if (decoded === undefined) return undefined;
      chunks.push(decoded);
      index = cursor;
      continue;
    }
    if (char === "$" && word[index + 1] === '"') {
      index++;
      continue;
    }
    if (char === '"') {
      index++;
      let spanStart = index;
      let closed = false;
      while (index < word.length) {
        SHELL_LITERAL_DOUBLE_SPECIAL.lastIndex = index;
        const match = SHELL_LITERAL_DOUBLE_SPECIAL.exec(word);
        if (!match) return undefined;
        const special = match.index;
        const next = match[0];
        if (next === '"') {
          if (special > spanStart) chunks.push(word.slice(spanStart, special));
          index = special + 1;
          closed = true;
          break;
        }
        if (next === "$" || next === "`") return undefined;
        if (special > spanStart) chunks.push(word.slice(spanStart, special));
        const escaped = word[special + 1];
        if (escaped === undefined) return undefined;
        if (escaped === "\n") { index = special + 2; spanStart = index; continue; }
        if (escaped === "\r" && word[special + 2] === "\n") { index = special + 3; spanStart = index; continue; }
        if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") chunks.push(escaped);
        else chunks.push(`\\${escaped}`);
        index = special + 2;
        spanStart = index;
      }
      if (!closed) return undefined;
      continue;
    }
    if (char === "\\") {
      const escaped = word[index + 1];
      if (escaped === undefined) return undefined;
      if (escaped === "\n") { index += 2; continue; }
      if (escaped === "\r" && word[index + 2] === "\n") { index += 3; continue; }
      chunks.push(escaped);
      index += 2;
      continue;
    }
    if (char === "~" && index === 0) return undefined;
    SHELL_LITERAL_SPECIAL.lastIndex = index;
    const match = SHELL_LITERAL_SPECIAL.exec(word);
    if (!match) {
      chunks.push(word.slice(index));
      break;
    }
    const special = match.index;
    if (special > index) {
      chunks.push(word.slice(index, special));
      index = special;
      continue;
    }
    return undefined;
  }
  return chunks.join("");
}

function parseHeredocDelimiter(raw: string | undefined): { delimiter: string; quoted: boolean } | undefined {
  if (raw === undefined) return undefined;
  const chunks: string[] = [];
  let quoted = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return undefined;
      chunks.push(raw.slice(i + 1, end));
      quoted = true;
      i = end + 1;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      let cursor = i + 2;
      let body = "";
      let closed = false;
      while (cursor < raw.length) {
        const current = raw[cursor] ?? "";
        if (current === "\\") {
          const escaped = raw[cursor + 1];
          if (escaped === undefined) return undefined;
          body += `\\${escaped}`;
          cursor += 2;
          continue;
        }
        if (current === "'") { closed = true; cursor++; break; }
        body += current;
        cursor++;
      }
      if (!closed) return undefined;
      const decoded = decodeShellAnsiC(body);
      if (decoded === undefined) return undefined;
      chunks.push(decoded);
      quoted = true;
      i = cursor;
      continue;
    }
    if (ch === "$" && raw[i + 1] === '"') { quoted = true; i++; continue; }
    if (ch === '"') {
      let cursor = i + 1;
      let closed = false;
      while (cursor < raw.length) {
        const current = raw[cursor] ?? "";
        if (current === "\\") {
          const escaped = raw[cursor + 1];
          if (escaped === undefined) return undefined;
          if (escaped === "\n") { cursor += 2; continue; }
          if (escaped === "\r" && raw[cursor + 2] === "\n") { cursor += 3; continue; }
          if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") chunks.push(escaped);
          else chunks.push(`\\${escaped}`);
          cursor += 2;
          continue;
        }
        if (current === '"') { closed = true; cursor++; break; }
        chunks.push(current);
        cursor++;
      }
      if (!closed) return undefined;
      quoted = true;
      i = cursor;
      continue;
    }
    if (ch === "\\") {
      const escaped = raw[i + 1];
      if (escaped === undefined) return undefined;
      if (escaped === "\n") { i += 2; continue; }
      if (escaped === "\r" && raw[i + 2] === "\n") { i += 3; continue; }
      chunks.push(escaped);
      quoted = true;
      i += 2;
      continue;
    }
    chunks.push(ch);
    i++;
  }
  return { delimiter: chunks.join(""), quoted };
}

interface HeredocInfo {
  marker?: string;
  delimiter?: string;
  quoted: boolean;
  stripTabs: boolean;
  body?: string;
  unresolved?: boolean;
}

interface ResolvedHeredoc {
  text?: string;
  substitutions: string[];
  expanded: boolean;
}

function resolveHeredocBody(body: string | undefined, quoted: boolean): ResolvedHeredoc {
  if (body === undefined) return { text: undefined, substitutions: [], expanded: false };
  if (quoted) return { text: body, substitutions: [], expanded: false };
  let out = "";
  const substitutions: string[] = [];
  let expanded = false;
  let unknown = false;
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === undefined) { out += "\\"; i++; continue; }
      if (next === "$" || next === "`" || next === "\\") { out += next; i += 2; continue; }
      if (next === "\n") { i += 2; continue; }
      if (next === "\r" && body[i + 2] === "\n") { i += 3; continue; }
      out += "\\";
      i++;
      continue;
    }
    if (ch === "$" && body[i + 1] === "(") {
      expanded = true;
      if (body[i + 2] === "(") {
        out += "0";
        i = scanBalancedParens(body, i + 1);
        continue;
      }
      const sub = scanCommandSub(body, i);
      substitutions.push(sub.inner);
      const text = commandSubOutput(sub.inner);
      if (text === undefined) unknown = true;
      else out += text;
      i = sub.next;
      continue;
    }
    if (ch === "`") {
      expanded = true;
      const sub = scanBacktick(body, i);
      substitutions.push(sub.inner);
      const text = commandSubOutput(sub.inner);
      if (text === undefined) unknown = true;
      else out += text;
      i = sub.next;
      continue;
    }
    if (ch === "$") {
      const next = body[i + 1];
      if (next !== undefined && /[A-Za-z_{(@*#?$!0-9-]/.test(next)) {
        expanded = true;
        unknown = true;
        i += 2;
        continue;
      }
      out += "$";
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: unknown ? undefined : out, substitutions, expanded };
}

function scanBalancedParens(command: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      i = end < 0 ? command.length : end + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < command.length) {
        if (command[i] === "\\") i += 2;
        else if (command[i] === '"') { i++; break; }
        else i++;
      }
      continue;
    }
    if (ch === "\\") { i += 2; continue; }
    if (ch === "`") { i = scanBacktick(command, i).next; continue; }
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return command.length;
}

interface SubScan {
  inner: string;
  next: number;
}

function decodeBacktickSource(inner: string): string {
  let out = "";
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i] ?? "";
    if (ch === "\\") {
      const next = inner[i + 1];
      if (next === undefined) { out += "\\"; i++; continue; }
      if (next === "\\" || next === "`" || next === "$" || next === "\n") {
        if (next !== "\n") out += next;
        i += 2;
        continue;
      }
      out += `\\${next}`;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function scanBacktick(command: string, start: number): SubScan {
  let i = start + 1;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === "\\") { i += 2; continue; }
    if (ch === "`") return { inner: decodeBacktickSource(command.slice(start + 1, i)), next: i + 1 };
    i++;
  }
  return { inner: decodeBacktickSource(command.slice(start + 1)), next: command.length };
}

function scanCommandGroupEnd(command: string, contentStart: number): number {
  let depth = 1;
  let i = contentStart;
  const pending: { delimiter: string; stripTabs: boolean }[] = [];
  const skipAnsiCQuote = (start: number): number => {
    let cursor = start + 2;
    while (cursor < command.length) {
      if (command[cursor] === "\\") { cursor += 2; continue; }
      if (command[cursor] === "'") return cursor + 1;
      cursor++;
    }
    return command.length;
  };
  const skipDoubleQuote = (start: number): number => {
    let cursor = start + 1;
    while (cursor < command.length) {
      const inner = command[cursor] ?? "";
      if (inner === "\\") { cursor += 2; continue; }
      if (inner === '"') return cursor + 1;
      if (inner === "$" && command[cursor + 1] === "(") {
        if (command[cursor + 2] === "(") cursor = scanBalancedParens(command, cursor + 1);
        else cursor = scanCommandSub(command, cursor).next;
        continue;
      }
      if (inner === "`") { cursor = scanBacktick(command, cursor).next; continue; }
      cursor++;
    }
    return command.length;
  };
  const skipBraceExpansion = (start: number): number => {
    let cursor = start + 2;
    let braceDepth = 1;
    while (cursor < command.length) {
      const current = command[cursor] ?? "";
      if (current === "\\") { cursor += 2; continue; }
      if (current === "'") {
        const end = command.indexOf("'", cursor + 1);
        cursor = end < 0 ? command.length : end + 1;
        continue;
      }
      if (current === "$" && command[cursor + 1] === "'") { cursor = skipAnsiCQuote(cursor); continue; }
      if (current === '"') { cursor = skipDoubleQuote(cursor); continue; }
      if (current === "$" && command[cursor + 1] === "(") {
        if (command[cursor + 2] === "(") cursor = scanBalancedParens(command, cursor + 1);
        else cursor = scanCommandSub(command, cursor).next;
        continue;
      }
      if (current === "`") { cursor = scanBacktick(command, cursor).next; continue; }
      if (current === "{") braceDepth++;
      else if (current === "}") {
        braceDepth--;
        if (braceDepth === 0) return cursor + 1;
      }
      cursor++;
    }
    return command.length;
  };
  const consumeHeredocs = (): void => {
    let lineStart = i + 1;
    for (const entry of pending) {
      let search = lineStart;
      let found = false;
      while (search <= command.length) {
        const newline = command.indexOf("\n", search);
        const end = newline < 0 ? command.length : newline;
        const rawLine = command.slice(search, end).replace(/\r$/, "");
        const line = entry.stripTabs ? rawLine.replace(/^\t*/, "") : rawLine;
        if (line === entry.delimiter) {
          lineStart = newline < 0 ? command.length : newline + 1;
          found = true;
          break;
        }
        if (newline < 0) break;
        search = newline + 1;
      }
      if (!found) lineStart = command.length;
    }
    pending.length = 0;
    i = lineStart;
  };
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === "\n") {
      if (pending.length > 0) consumeHeredocs();
      else i++;
      continue;
    }
    if (ch === "#" && (i === contentStart || /[\s;|&()]/.test(command[i - 1] ?? ""))) {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      i = end < 0 ? command.length : end + 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") { i = skipAnsiCQuote(i); continue; }
    if (ch === '"') { i = skipDoubleQuote(i); continue; }
    if (ch === "\\") { i += 2; continue; }
    if (ch === "`") { i = scanBacktick(command, i).next; continue; }
    if (ch === "$" && command[i + 1] === "{") { i = skipBraceExpansion(i); continue; }
    if (ch === "$" && command[i + 1] === "(") {
      if (command[i + 2] === "(") i = scanBalancedParens(command, i + 1);
      else i = scanCommandSub(command, i).next;
      continue;
    }
    if (ch === "(" && command[i + 1] === "(") { i = scanBalancedParens(command, i); continue; }
    if (ch === "<" && command[i + 1] === "<") {
      if (command[i + 2] === "<") { i += 3; continue; }
      let cursor = i + 2;
      let stripTabs = false;
      if (command[cursor] === "-") { stripTabs = true; cursor++; }
      while (cursor < command.length && (command[cursor] === " " || command[cursor] === "\t" || command[cursor] === "\r")) cursor++;
      let raw = "";
      while (cursor < command.length) {
        const current = command[cursor] ?? "";
        if (current === "'") {
          const end = command.indexOf("'", cursor + 1);
          if (end < 0) { raw += command.slice(cursor); cursor = command.length; break; }
          raw += command.slice(cursor, end + 1);
          cursor = end + 1;
          continue;
        }
        if (current === "$" && command[cursor + 1] === "'") {
          const end = skipAnsiCQuote(cursor);
          raw += command.slice(cursor, end);
          cursor = end;
          continue;
        }
        if (current === '"') {
          const end = skipDoubleQuote(cursor);
          raw += command.slice(cursor, end);
          cursor = end;
          continue;
        }
        if (current === "\\") { raw += command.slice(cursor, cursor + 2); cursor += 2; continue; }
        if (isShellWordStop(command, cursor)) break;
        raw += current;
        cursor++;
      }
      const parsed = parseHeredocDelimiter(raw);
      if (parsed) pending.push({ delimiter: parsed.delimiter, stripTabs });
      i = cursor;
      continue;
    }
    if (ch === "(") { depth++; i++; continue; }
    if (ch === ")") {
      depth--;
      if (depth === 0) return i;
      i++;
      continue;
    }
    i++;
  }
  return command.length;
}

function scanCommandSub(command: string, start: number): SubScan {
  const close = scanCommandGroupEnd(command, start + 2);
  return close < command.length
    ? { inner: command.slice(start + 2, close), next: close + 1 }
    : { inner: command.slice(start + 2), next: command.length };
}

interface ShellWordScan {
  raw: string;
  next: number;
  substitutions: string[];
  processSubstitution: boolean;
}

function isShellWordStop(command: string, index: number): boolean {
  const ch = command[index];
  if (ch === undefined) return true;
  if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") return true;
  if (ch === "|" || ch === "&" || ch === ";" || ch === "(" || ch === ")") return true;
  if (ch === "<" || ch === ">") {
    if (command[index + 1] === "(") return false;
    return true;
  }
  return false;
}

function scanShellWord(command: string, start: number): ShellWordScan {
  const chunks: string[] = [];
  const substitutions: string[] = [];
  let processSubstitution = false;
  let i = start;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (isShellWordStop(command, i)) break;
    if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
      const close = scanCommandGroupEnd(command, i + 2);
      const end = close < command.length ? close + 1 : command.length;
      chunks.push(command.slice(i, end));
      substitutions.push(command.slice(i + 2, close));
      processSubstitution = true;
      i = end;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end + 1;
      chunks.push(command.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"') {
      let cursor = i + 1;
      let closed = false;
      while (cursor < command.length) {
        const inner = command[cursor] ?? "";
        if (inner === "\\") { cursor += 2; continue; }
        if (inner === '"') { closed = true; cursor++; break; }
        if (inner === "$" && command[cursor + 1] === "(") {
          if (command[cursor + 2] === "(") {
            cursor = scanBalancedParens(command, cursor + 1);
          } else {
            const sub = scanCommandSub(command, cursor);
            substitutions.push(sub.inner);
            cursor = sub.next;
          }
          continue;
        }
        if (inner === "`") {
          const sub = scanBacktick(command, cursor);
          substitutions.push(sub.inner);
          cursor = sub.next;
          continue;
        }
        cursor++;
      }
      const stop = closed ? cursor : command.length;
      chunks.push(command.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) { chunks.push("\\"); i++; break; }
      if (next === "\n") { i += 2; continue; }
      if (next === "\r" && command[i + 2] === "\n") { i += 3; continue; }
      chunks.push(`\\${next}`);
      i += 2;
      continue;
    }
    if (ch === "$") {
      const next = command[i + 1];
      if (next === "(") {
        if (command[i + 2] === "(") {
          const end = scanBalancedParens(command, i + 1);
          chunks.push(command.slice(i, end));
          i = end;
          continue;
        }
        const sub = scanCommandSub(command, i);
        chunks.push(command.slice(i, sub.next));
        substitutions.push(sub.inner);
        i = sub.next;
        continue;
      }
      if (next === "'") {
        let cursor = i + 2;
        let closed = false;
        while (cursor < command.length) {
          if (command[cursor] === "\\") { cursor += 2; continue; }
          if (command[cursor] === "'") { closed = true; cursor++; break; }
          cursor++;
        }
        const stop = closed ? cursor : command.length;
        chunks.push(command.slice(i, stop));
        i = stop;
        continue;
      }
      if (next === "{") {
        let cursor = i + 2;
        let depth = 1;
        while (cursor < command.length) {
          const current = command[cursor] ?? "";
          if (current === "\\") { cursor += 2; continue; }
          if (current === "'") {
            const end = command.indexOf("'", cursor + 1);
            cursor = end < 0 ? command.length : end + 1;
            continue;
          }
          if (current === '"') {
            cursor++;
            while (cursor < command.length) {
              if (command[cursor] === "\\") cursor += 2;
              else if (command[cursor] === '"') { cursor++; break; }
              else cursor++;
            }
            continue;
          }
          if (current === "$" && command[cursor + 1] === "(") {
            if (command[cursor + 2] === "(") {
              cursor = scanBalancedParens(command, cursor + 1);
            } else {
              const sub = scanCommandSub(command, cursor);
              substitutions.push(sub.inner);
              cursor = sub.next;
            }
            continue;
          }
          if (current === "`") {
            const sub = scanBacktick(command, cursor);
            substitutions.push(sub.inner);
            cursor = sub.next;
            continue;
          }
          if (current === "{") depth++;
          else if (current === "}") { depth--; if (depth === 0) { cursor++; break; } }
          cursor++;
        }
        chunks.push(command.slice(i, cursor));
        i = cursor;
        continue;
      }
      chunks.push("$");
      i++;
      continue;
    }
    if (ch === "`") {
      const sub = scanBacktick(command, i);
      chunks.push(command.slice(i, sub.next));
      substitutions.push(sub.inner);
      i = sub.next;
      continue;
    }
    chunks.push(ch);
    i++;
  }
  return { raw: chunks.join(""), next: i, substitutions, processSubstitution };
}

interface WordToken {
  kind: "word";
  raw: string;
  substitutions: string[];
  processSubstitution?: boolean;
}

interface RedirectToken {
  kind: "redirect";
  fd: string;
  op: string;
  targetRaw?: string;
  targetSubstitutions?: string[];
  targetProcessSubstitution?: boolean;
  heredoc?: HeredocInfo;
}

interface ControlToken {
  kind: "control";
  op: string;
}

interface NewlineToken {
  kind: "newline";
}

type ShellToken = WordToken | RedirectToken | ControlToken | NewlineToken;

function redirectAt(command: string, index: number): { op: string; length: number } | undefined {
  const match = /^(<<<|<<-|<<|>>|>\||<>|>&|<&|<|>)/.exec(command.slice(index));
  if (!match) return undefined;
  return { op: match[1] ?? "", length: match[1]?.length ?? 0 };
}

function scanConditionalOrArithmetic(command: string, start: number, kind: "conditional" | "arithmetic"): ShellWordScan {
  const substitutions: string[] = [];
  if (kind === "arithmetic") {
    let cursor = start;
    let depth = 0;
    while (cursor < command.length) {
      const ch = command[cursor] ?? "";
      if (ch === "'") { const end = command.indexOf("'", cursor + 1); cursor = end < 0 ? command.length : end + 1; continue; }
      if (ch === '"') { const sub = scanShellWord(command, cursor); cursor = sub.next; substitutions.push(...sub.substitutions); continue; }
      if (ch === "\\") { cursor += 2; continue; }
      if (ch === "$" && command[cursor + 1] === "(") {
        if (command[cursor + 2] === "(") cursor = scanBalancedParens(command, cursor + 1);
        else { const sub = scanCommandSub(command, cursor); substitutions.push(sub.inner); cursor = sub.next; }
        continue;
      }
      if (ch === "`") { const sub = scanBacktick(command, cursor); substitutions.push(sub.inner); cursor = sub.next; continue; }
      if (ch === "(") depth++;
      if (ch === ")") {
        depth--;
        if (depth === 0) { cursor++; break; }
      }
      cursor++;
    }
    return { raw: command.slice(start, cursor), next: cursor, substitutions, processSubstitution: false };
  }
  let cursor = start + 2;
  while (cursor < command.length) {
    const ch = command[cursor] ?? "";
    if (ch === "'") { const end = command.indexOf("'", cursor + 1); cursor = end < 0 ? command.length : end + 1; continue; }
    if (ch === '"') {
      let c = cursor + 1;
      while (c < command.length) {
        if (command[c] === "\\") { c += 2; continue; }
        if (command[c] === '"') { c++; break; }
        if (command[c] === "$" && command[c + 1] === "(") {
          if (command[c + 2] === "(") c = scanBalancedParens(command, c + 1);
          else { const sub = scanCommandSub(command, c); substitutions.push(sub.inner); c = sub.next; }
          continue;
        }
        if (command[c] === "`") { const sub = scanBacktick(command, c); substitutions.push(sub.inner); c = sub.next; continue; }
        c++;
      }
      cursor = c;
      continue;
    }
    if (ch === "\\") { cursor += 2; continue; }
    if (ch === "$" && command[cursor + 1] === "(") {
      if (command[cursor + 2] === "(") cursor = scanBalancedParens(command, cursor + 1);
      else { const sub = scanCommandSub(command, cursor); substitutions.push(sub.inner); cursor = sub.next; }
      continue;
    }
    if (ch === "`") { const sub = scanBacktick(command, cursor); substitutions.push(sub.inner); cursor = sub.next; continue; }
    if (ch === "]" && command[cursor + 1] === "]" && (cursor + 2 >= command.length || isShellWordStop(command, cursor + 2))) {
      cursor += 2;
      break;
    }
    cursor++;
  }
  return { raw: command.slice(start, cursor), next: cursor, substitutions, processSubstitution: false };
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  interface Pending {
    token: RedirectToken;
    markerRaw?: string;
    stripTabs: boolean;
  }
  let pending: Pending[] = [];
  let index = 0;

  const consumeHeredocs = () => {
    for (const descriptor of pending) {
      if (descriptor.token.heredoc) continue;
      const parsed = descriptor.markerRaw === undefined ? undefined : parseHeredocDelimiter(descriptor.markerRaw);
      if (!parsed) {
        descriptor.token.heredoc = {
          marker: descriptor.markerRaw,
          quoted: true,
          stripTabs: descriptor.stripTabs,
          body: undefined,
          unresolved: true,
        };
        index = command.length;
        continue;
      }
      const lineStart = index;
      let cursor = index;
      let found = false;
      while (cursor <= command.length) {
        const newline = command.indexOf("\n", cursor);
        const end = newline < 0 ? command.length : newline;
        const rawLine = command.slice(cursor, end).replace(/\r$/, "");
        const line = descriptor.stripTabs ? rawLine.replace(/^\t*/, "") : rawLine;
        if (line === parsed.delimiter) {
          let body = command.slice(lineStart, cursor);
          if (descriptor.stripTabs) body = body.replace(/^\t+/gm, "");
          descriptor.token.heredoc = {
            marker: descriptor.markerRaw,
            delimiter: parsed.delimiter,
            quoted: parsed.quoted,
            stripTabs: descriptor.stripTabs,
            body,
          };
          index = newline < 0 ? command.length : newline + 1;
          found = true;
          break;
        }
        if (newline < 0) break;
        cursor = newline + 1;
      }
      if (!found) {
        let body = command.slice(lineStart);
        if (descriptor.stripTabs) body = body.replace(/^\t+/gm, "");
        descriptor.token.heredoc = {
          marker: descriptor.markerRaw,
          delimiter: parsed.delimiter,
          quoted: parsed.quoted,
          stripTabs: descriptor.stripTabs,
          body,
        };
        index = command.length;
      }
    }
    pending = [];
  };

  const skipRedirectSpace = () => {
    while (index < command.length) {
      const ch = command[index] ?? "";
      if (ch === " " || ch === "\t" || ch === "\r") { index++; continue; }
      if (ch === "\\" && command[index + 1] === "\n") { index += 2; continue; }
      break;
    }
  };

  const readRedirect = (fd: string, op: string, opLength: number) => {
    const normalizedFd = fd === "" ? "" : fd.replace(/^0+(?=\d)/, "");
    index += opLength;
    skipRedirectSpace();
    let targetRaw: string | undefined;
    let targetSubstitutions: string[] | undefined;
    let targetProcessSubstitution = false;
    if (index < command.length && !isShellWordStop(command, index) && command[index] !== "#") {
      const word = scanShellWord(command, index);
      if (word.raw !== "") {
        targetRaw = word.raw;
        if (word.substitutions.length > 0) targetSubstitutions = word.substitutions;
        targetProcessSubstitution = word.processSubstitution && (word.raw.startsWith(">(") || word.raw.startsWith("<("));
        index = word.next;
      }
    }
    const token: RedirectToken = {
      kind: "redirect",
      fd: normalizedFd,
      op,
      ...(targetRaw === undefined ? {} : { targetRaw }),
      ...(targetSubstitutions === undefined ? {} : { targetSubstitutions }),
      ...(targetProcessSubstitution ? { targetProcessSubstitution: true } : {}),
    };
    tokens.push(token);
    if (op === "<<" || op === "<<-") {
      pending.push({ token, ...(targetRaw === undefined ? {} : { markerRaw: targetRaw }), stripTabs: op === "<<-" });
    }
  };

  while (index < command.length) {
    const char = command[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") { index++; continue; }
    if (char === "\\" && (command[index + 1] === "\n" || (command[index + 1] === "\r" && command[index + 2] === "\n"))) {
      index += command[index + 1] === "\n" ? 2 : 3;
      continue;
    }
    if (char === "\n") {
      tokens.push({ kind: "newline" });
      index++;
      consumeHeredocs();
      continue;
    }
    if (char === "#") {
      while (index < command.length && command[index] !== "\n") index++;
      continue;
    }
    if (char === "(" && command[index + 1] === "(") {
      const scanned = scanConditionalOrArithmetic(command, index, "arithmetic");
      tokens.push({ kind: "word", raw: scanned.raw, substitutions: scanned.substitutions });
      index = scanned.next;
      continue;
    }
    if (char === "[" && command[index + 1] === "[" && (index + 2 >= command.length || isShellWordStop(command, index + 2))) {
      const scanned = scanConditionalOrArithmetic(command, index, "conditional");
      tokens.push({ kind: "word", raw: scanned.raw, substitutions: scanned.substitutions });
      index = scanned.next;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "control", op: char });
      index++;
      continue;
    }
    if (char === "&") {
      const op = command.startsWith("&>>", index) ? "&>>" : command.startsWith("&>", index) ? "&>" : command.startsWith("&&", index) ? "&&" : "&";
      if (op === "&>>" || op === "&>") {
        readRedirect("", op, op.length);
      } else {
        tokens.push({ kind: "control", op });
        index += op.length;
      }
      continue;
    }
    if (char === "|") {
      const op = command.startsWith("||", index) ? "||" : command.startsWith("|&", index) ? "|&" : "|";
      tokens.push({ kind: "control", op });
      index += op.length;
      continue;
    }
    if (char === ";") {
      const op = command.startsWith(";;&", index) ? ";;&" : command.startsWith(";;", index) ? ";;"
        : command.startsWith(";&", index) ? ";&" : ";";
      tokens.push({ kind: "control", op });
      index += op.length;
      continue;
    }
    if (char === "<" || char === ">") {
      if (command[index + 1] !== "(") {
        const redirect = redirectAt(command, index);
        if (redirect) {
          readRedirect("", redirect.op, redirect.length);
          continue;
        }
      }
    }
    if (char >= "0" && char <= "9") {
      let digitsEnd = index;
      while (digitsEnd < command.length) {
        const code = command.charCodeAt(digitsEnd);
        if (code < 48 || code > 57) break;
        digitsEnd++;
      }
      const redirect = redirectAt(command, digitsEnd);
      if (redirect && !(command[digitsEnd] === "<" && command[digitsEnd + 1] === "<" && command[digitsEnd + 2] === "(") &&
          !(command[digitsEnd] === ">" && command[digitsEnd + 1] === "(")) {
        readRedirect(command.slice(index, digitsEnd), redirect.op, digitsEnd + redirect.length - index);
        continue;
      }
    }
    if (isShellWordStop(command, index)) {
      index++;
      continue;
    }
    const word = scanShellWord(command, index);
    if (word.raw === "" && word.next <= index) { index++; continue; }
    tokens.push({
      kind: "word",
      raw: word.raw,
      substitutions: word.substitutions,
      ...(word.processSubstitution ? { processSubstitution: true } : {}),
    });
    index = word.next;
  }
  if (pending.length > 0) consumeHeredocs();
  return tokens;
}

interface ParsedRedirection {
  fd: string;
  op: string;
  targetRaw?: string;
  targetSubstitutions?: string[];
  targetProcessSubstitution?: boolean;
  heredoc?: HeredocInfo;
}

interface CompoundCommand {
  body: ParsedCommand[][];
  iterations?: number;
  headerWords?: WordToken[];
  headerCommands?: ParsedCommand[][];
  branches?: ParsedCommand[][][];
}

interface ParsedCommand {
  words: WordToken[];
  redirections: ParsedRedirection[];
  compound?: CompoundCommand;
}

type StdinSource =
  | { kind: "heredoc"; heredoc: HeredocInfo }
  | { kind: "herestring"; raw: string }
  | { kind: "file"; raw?: string }
  | { kind: "pipe"; content?: string }
  | { kind: "unknown" };

function parseRedirectionToken(token: RedirectToken): ParsedRedirection {
  return {
    fd: token.fd,
    op: token.op,
    ...(token.targetRaw === undefined ? {} : { targetRaw: token.targetRaw }),
    ...(token.targetSubstitutions === undefined ? {} : { targetSubstitutions: token.targetSubstitutions }),
    ...(token.targetProcessSubstitution ? { targetProcessSubstitution: true } : {}),
    ...(token.heredoc === undefined ? {} : { heredoc: token.heredoc }),
  };
}

function parseCommandTokens(tokens: ShellToken[]): ParsedCommand {
  const words: WordToken[] = [];
  const redirections: ParsedRedirection[] = [];
  for (const token of tokens) {
    if (token.kind === "word") words.push(token);
    else if (token.kind === "redirect") redirections.push(parseRedirectionToken(token));
  }
  return { words, redirections };
}

function redirectionStdout(redirection: ParsedRedirection): boolean {
  const { fd, op, targetRaw } = redirection;
  if (op === ">" || op === ">>" || op === ">|") return fd === "" || fd === "1";
  if (op === "&>" || op === "&>>") return true;
  if (op === ">&") {
    if (targetRaw === undefined) return false;
    const literal = expandShellWord(targetRaw, true);
    if (literal === "-" || (literal !== undefined && /^\d+$/.test(literal))) return false;
    return fd === "" || fd === "1";
  }
  return false;
}

function finalStdin(redirections: ParsedRedirection[]): StdinSource | undefined {
  let stdin: StdinSource | undefined;
  for (const redirection of redirections) {
    const isStdinFd = redirection.fd === "" || redirection.fd === "0";
    if ((redirection.op === "<" || redirection.op === "<>") && isStdinFd) {
      stdin = { kind: "file", ...(redirection.targetRaw === undefined ? {} : { raw: redirection.targetRaw }) };
    } else if ((redirection.op === "<<" || redirection.op === "<<-") && isStdinFd && redirection.heredoc) {
      stdin = { kind: "heredoc", heredoc: redirection.heredoc };
    } else if (redirection.op === "<<<" && isStdinFd && redirection.targetRaw !== undefined) {
      stdin = { kind: "herestring", raw: redirection.targetRaw };
    } else if ((redirection.op === "<&" || (redirection.op === ">&" && redirection.fd === "0")) && isStdinFd) {
      stdin = { kind: "unknown" };
    }
  }
  return stdin;
}

function stdinContent(stdin: StdinSource | undefined): string | undefined {
  if (stdin?.kind === "heredoc") {
    const resolved = resolveHeredocBody(stdin.heredoc.body, stdin.heredoc.quoted);
    return resolved.text;
  }
  if (stdin?.kind === "herestring") {
    const literal = expandShellWord(stdin.raw);
    return literal === undefined ? undefined : `${literal}\n`;
  }
  if (stdin?.kind === "pipe") return stdin.content;
  if (stdin?.kind === "file") return processSubstitutionOutput(stdin.raw);
  return undefined;
}

function writeContent(executable: string, args: string[], stdin: StdinSource | undefined): string | undefined {
  if (executable === "cat") {
    if (args.length === 0) return stdinContent(stdin);
    let out = "";
    let sawInput = false;
    for (const raw of args) {
      if (raw.startsWith("<(") && raw.endsWith(")")) {
        const text = processSubstitutionOutput(raw);
        if (text === undefined) return undefined;
        out += text;
        sawInput = true;
        continue;
      }
      const literal = shellLiteral(raw);
      if (literal === "-") {
        const text = stdinContent(stdin);
        if (text === undefined) return undefined;
        out += text;
        sawInput = true;
        continue;
      }
      return undefined;
    }
    return sawInput ? out : undefined;
  }
  if (executable !== "echo" && executable !== "printf") return undefined;
  if (executable === "printf") {
    const literals = args.flatMap((arg) => {
      const fields = expandShellWordFields(arg);
      return fields === undefined ? [undefined] : fields;
    });
    let index = 0;
    let suppressOutput = false;
    while (index < literals.length) {
      const word = literals[index];
      if (word === undefined) return undefined;
      if (word === "--") { index++; break; }
      if (word === "-v") {
        suppressOutput = true;
        if (index + 1 >= literals.length) return undefined;
        index += 2;
        continue;
      }
      if (word.startsWith("-v") && word.length > 2) {
        suppressOutput = true;
        index++;
        continue;
      }
      if (word.startsWith("-") && word !== "-") return undefined;
      break;
    }
    if (suppressOutput) return "";
    const format = literals[index];
    if (format === undefined) return undefined;
    const rawValues = literals.slice(index + 1);
    const hasConversion = /%[^%]/.test(format) || /%$/.test(format);
    if (hasConversion && rawValues.some((value) => value === undefined)) return undefined;
    const values = rawValues.map((value) => value ?? "");
    return evaluatePrintf(format, values);
  }
  const literals = args.map((arg) => expandShellWord(arg, false, true));
  if (literals.includes(undefined)) return undefined;
  const values = literals as string[];
  let noNewline = false;
  let interpretEscapes = false;
  let argIndex = 0;
  while (argIndex < values.length) {
    const value = values[argIndex] ?? "";
    if (!/^-[neE]+$/.test(value)) break;
    for (let offset = 1; offset < value.length; offset++) {
      const flag = value[offset];
      if (flag === "n") noNewline = true;
      else if (flag === "e") interpretEscapes = true;
      else if (flag === "E") interpretEscapes = false;
    }
    argIndex++;
  }
  const contentValues = values.slice(argIndex);
  if (!interpretEscapes) {
    return contentValues.join(" ") + (noNewline ? "" : "\n");
  }
  let out = "";
  let stopped = false;
  for (let index = 0; index < contentValues.length; index++) {
    if (index > 0) out += " ";
    const decoded = decodePrintfString(contentValues[index] ?? "", true);
    if (!decoded) return undefined;
    out += decoded.text;
    if (decoded.stopped) { stopped = true; break; }
  }
  return out + (stopped || noNewline ? "" : "\n");
}

interface ScriptToken {
  kind: "id" | "string" | "number" | "punct" | "regex" | "newline";
  value: string;
  literal?: string;
  regexAfter?: boolean;
  template?: boolean;
}

const NEWLINE_TOKEN: ScriptToken = { kind: "newline", value: "\n" };

interface ScriptValue {
  kind: "text" | "path" | "handle" | "other" | "ref";
  text?: string;
  refName?: string;
  delta?: EditCount;
  writable?: boolean;
}

interface CallArgs {
  positional: ScriptValue[];
  named: Map<string, ScriptValue>;
}

const JS_REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await", "new", "else", "do",
  "if", "while", "for", "with", "switch", "catch",
]);
const JS_CONTROL_PAREN = new Set(["if", "while", "for", "with", "switch", "catch"]);
const SCRIPT_NUMBER = /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)/y;

function joinPathParts(parts: string[], absoluteOverride: boolean): string {
  let result = "";
  for (const part of parts) {
    if (part === "") continue;
    if (result === "") { result = part; continue; }
    if (absoluteOverride && part.startsWith("/")) { result = part; continue; }
    const left = result.replace(/\/+$/, "");
    const right = part.replace(/^\/+/, "");
    result = left === "" ? `/${right}` : `${left}/${right}`;
  }
  return result;
}
const PYTHON_OP = /(?:\*\*=|\/\/=|>>=|<<=|:=|->|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|==|!=|<=|>=|\/\/|\*\*|<<|>>)/y;
const PYTHON_STRING_PREFIX = /([rRbBuUfF]{1,2})(?=['"])/y;
const JS_OP = /(?:===|!==|>>>|\*\*=|>>=|<<=|&&=|\|\|=|\?\?=|=>|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\.\.\.|\+\+|--|\*\*|<<|>>)/y;
const PYTHON_PREFIX_KEYWORDS = new Set(["await", "not"]);
const JS_PREFIX_KEYWORDS = new Set(["await", "new", "yield", "void", "delete", "typeof"]);
const PREFIX_PUNCT = new Set(["+", "-", "!", "~"]);
const BINARY_OPERATORS = new Set([
  "+", "-", "*", "/", "%", "**", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "&&", "||", "??", "&", "|", "^", "<<", ">>", "=>",
]);
const WORD_OPERATORS = new Set(["and", "or", "in", "is", "if", "else", "as"]);
const ASSIGNMENT_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "//=", "**=", "&=", "|=", "^=", ">>=", "<<="]);
const ARG_STOP = new Set([",", ")"]);
const WITH_STOP = new Set(["as", ",", ":", ")"]);
const STATEMENT_STOP = new Set(["\n", ";", ":", ",", ")", "]", "}"]);
const RHS_STOP = new Set([",", "\n", ";"]);

function isIdentifierStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentifierPartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 36;
}

function fStringHasExpression(body: string): boolean {
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (ch === "{") {
      if (body[i + 1] === "{") { i += 2; continue; }
      return true;
    }
    if (ch === "}" && body[i + 1] === "}") { i += 2; continue; }
    i++;
  }
  return false;
}

function lexPython(source: string): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  let index = 0;
  let bracketDepth = 0;
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") { index++; continue; }
    if (char === "\\") {
      const next = source[index + 1];
      if (next === "\n") { index += 2; continue; }
      if (next === "\r" && source[index + 2] === "\n") { index += 3; continue; }
    }
    if (char === "\n") {
      if (bracketDepth === 0) tokens.push(NEWLINE_TOKEN);
      index++;
      continue;
    }
    if (char === "#") {
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    let prefix = "";
    let isStringStart = char === "'" || char === '"';
    if (!isStringStart && "rRbBuUfF".includes(char)) {
      PYTHON_STRING_PREFIX.lastIndex = index;
      const prefixMatch = PYTHON_STRING_PREFIX.exec(source);
      if (prefixMatch) {
        prefix = prefixMatch[1] ?? "";
        isStringStart = true;
      }
    }
    if (isStringStart) {
      index += prefix.length;
      const quoteText = source.startsWith("'''", index) ? "'''" : source.startsWith('"""', index) ? '"""' : source[index] ?? "";
      const opening: string = quoteText === "'''" || quoteText === '"""' ? quoteText : quoteText.slice(0, 1);
      index += opening.length;
      const bodyStart = index;
      let closeStart = source.length;
      let end = source.length;
      while (index < source.length) {
        if (source[index] === "\\") { index += 2; continue; }
        if (source.startsWith(opening, index)) {
          closeStart = index;
          end = index + opening.length;
          break;
        }
        index++;
      }
      index = end;
      const body = source.slice(bodyStart, closeStart);
      const lower = prefix.toLowerCase();
      const isF = lower.includes("f");
      const isRaw = lower.includes("r");
      const isBytes = lower.includes("b");
      let literal: string | undefined;
      if (isF && fStringHasExpression(body)) literal = undefined;
      else literal = decodePythonString(body, isRaw, isBytes);
      tokens.push({ kind: "string", value: body, ...(literal === undefined ? {} : { literal }) });
      continue;
    }
    if (isIdentifierStartCode(char.charCodeAt(0))) {
      let end = index + 1;
      while (end < source.length && isIdentifierPartCode(source.charCodeAt(end))) end++;
      tokens.push({ kind: "id", value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "." || (char >= "0" && char <= "9")) {
      SCRIPT_NUMBER.lastIndex = index;
      const number = SCRIPT_NUMBER.exec(source);
      if (number) {
        tokens.push({ kind: "number", value: number[0] });
        index += number[0].length;
        continue;
      }
    }
    PYTHON_OP.lastIndex = index;
    const op = PYTHON_OP.exec(source);
    if (op) {
      tokens.push({ kind: "punct", value: op[0] });
      index += op[0].length;
      continue;
    }
    tokens.push({ kind: "punct", value: char });
    if (char === "(" || char === "[" || char === "{") bracketDepth++;
    else if (char === ")" || char === "]" || char === "}") bracketDepth = Math.max(0, bracketDepth - 1);
    index++;
  }
  return tokens;
}

function scanJavaScriptString(source: string, start: number): { next: number; closed: boolean; body: string } {
  const quote = source[start] ?? "";
  let cursor = start + 1;
  const bodyStart = cursor;
  while (cursor < source.length) {
    const ch = source[cursor] ?? "";
    if (ch === "\\") { cursor += 2; continue; }
    if (ch === quote) return { next: cursor + 1, closed: true, body: source.slice(bodyStart, cursor) };
    if (ch === "\n") return { next: cursor, closed: false, body: source.slice(bodyStart, cursor) };
    cursor++;
  }
  return { next: source.length, closed: false, body: source.slice(bodyStart) };
}

function scanJavaScriptExpression(source: string, start: number): number {
  let i = start;
  let depth = 0;
  let canRegex = true;
  const parens: boolean[] = [];
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { i++; if (ch === "\n") canRegex = true; continue; }
    if (source.startsWith("//", i)) {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = scanJavaScriptString(source, i).next;
      canRegex = false;
      continue;
    }
    if (ch === "`") {
      i = scanJavaScriptTemplate(source, i).next;
      canRegex = false;
      continue;
    }
    if (ch === "/" && canRegex) {
      let cursor = i + 1;
      let inClass = false;
      let closed = false;
      while (cursor < source.length) {
        const current = source[cursor] ?? "";
        if (current === "\\") { cursor += 2; continue; }
        if (current === "\n") break;
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) { closed = true; break; }
        cursor++;
      }
      if (closed) {
        i = cursor + 1;
        while (i < source.length && /[A-Za-z]/.test(source[i] ?? "")) i++;
        canRegex = false;
        continue;
      }
    }
    if (isIdentifierStartCode(ch.charCodeAt(0))) {
      let end = i + 1;
      while (end < source.length && isIdentifierPartCode(source.charCodeAt(end))) end++;
      const word = source.slice(i, end);
      canRegex = JS_REGEX_KEYWORDS.has(word) || JS_CONTROL_PAREN.has(word);
      i = end;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      SCRIPT_NUMBER.lastIndex = i;
      const number = SCRIPT_NUMBER.exec(source);
      if (number) { i += number[0].length; canRegex = false; continue; }
      i++; canRegex = false; continue;
    }
    if (ch === "{") { depth++; i++; canRegex = true; continue; }
    if (ch === "}") {
      if (depth === 0) return i + 1;
      depth--;
      i++;
      canRegex = true;
      continue;
    }
    if (ch === "(") { parens.push(false); i++; canRegex = true; continue; }
    if (ch === ")") { parens.pop(); i++; canRegex = false; continue; }
    if (ch === "]" || ch === "++" || ch === "--") { i += ch === "]" ? 1 : 2; canRegex = false; continue; }
    i++;
    canRegex = true;
  }
  return source.length;
}

function scanJavaScriptTemplate(source: string, start: number): { next: number; interpolated: boolean } {
  let i = start + 1;
  let interpolated = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") { i += 2; continue; }
    if (ch === "`") return { next: i + 1, interpolated };
    if (ch === "$" && source[i + 1] === "{") {
      interpolated = true;
      i = scanJavaScriptExpression(source, i + 2);
      continue;
    }
    i++;
  }
  return { next: source.length, interpolated };
}

function lexJavaScript(source: string): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  let index = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const parenStack: boolean[] = [];

  const canStartRegex = (): boolean => {
    const last = tokens.at(-1);
    if (!last) return true;
    if (last.kind === "newline") return true;
    if (last.kind === "id") return JS_REGEX_KEYWORDS.has(last.value);
    if (last.kind === "punct") {
      if (last.value === ")") return last.regexAfter === true;
      if (last.value === "}") return true;
      return last.value !== "]" && last.value !== "++" && last.value !== "--";
    }
    return false;
  };

  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") { index++; continue; }
    if (char === "\\" && (source[index + 1] === "\n" || (source[index + 1] === "\r" && source[index + 2] === "\n"))) {
      index += source[index + 1] === "\n" ? 2 : 3;
      continue;
    }
    if (char === "\n") {
      if (parenDepth === 0 && bracketDepth === 0) tokens.push(NEWLINE_TOKEN);
      index++;
      continue;
    }
    if (source.startsWith("//", index)) {
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const scanned = scanJavaScriptString(source, index);
      const literal = scanned.closed ? decodeJavaScriptString(scanned.body) : undefined;
      tokens.push({ kind: "string", value: scanned.body, ...(literal === undefined ? {} : { literal }) });
      index = scanned.next;
      continue;
    }
    if (char === "`") {
      const scanned = scanJavaScriptTemplate(source, index);
      const closing = source[scanned.next - 1] === "`" ? scanned.next - 1 : source.length;
      const body = source.slice(index + 1, closing);
      const literal = !scanned.interpolated && source[closing] === "`" ? decodeJavaScriptString(body) : undefined;
      tokens.push({ kind: "string", value: body, template: true, ...(literal === undefined ? {} : { literal }) });
      index = scanned.next;
      continue;
    }
    if (char === "/" && canStartRegex()) {
      let cursor = index + 1;
      let inClass = false;
      let closed = false;
      while (cursor < source.length) {
        const current = source[cursor] ?? "";
        if (current === "\\") { cursor += 2; continue; }
        if (current === "\n") break;
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) { closed = true; break; }
        cursor++;
      }
      if (closed) {
        const closeIndex = cursor;
        cursor++;
        while (cursor < source.length) {
          const code = source.charCodeAt(cursor);
          if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) cursor++;
          else break;
        }
        const body = source.slice(index + 1, closeIndex);
        const literal = !/[.*+?()[\]{}^$|\\/]/.test(body) && !body.includes("\n") ? body : undefined;
        tokens.push({ kind: "regex", value: source.slice(index, cursor), ...(literal === undefined ? {} : { literal }) });
        index = cursor;
        continue;
      }
    }
    if (isIdentifierStartCode(char.charCodeAt(0))) {
      let end = index + 1;
      while (end < source.length && isIdentifierPartCode(source.charCodeAt(end))) end++;
      tokens.push({ kind: "id", value: source.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "." || (char >= "0" && char <= "9")) {
      SCRIPT_NUMBER.lastIndex = index;
      const number = SCRIPT_NUMBER.exec(source);
      if (number) {
        tokens.push({ kind: "number", value: number[0] });
        index += number[0].length;
        continue;
      }
    }
    JS_OP.lastIndex = index;
    const op = JS_OP.exec(source);
    if (op) {
      tokens.push({ kind: "punct", value: op[0] });
      index += op[0].length;
      continue;
    }
    if (char === "(") {
      const previous = tokens.at(-1);
      const control = previous?.kind === "id" && JS_CONTROL_PAREN.has(previous.value);
      parenStack.push(control);
      parenDepth++;
    } else if (char === ")") {
      const control = parenStack.pop() ?? false;
      parenDepth = Math.max(0, parenDepth - 1);
      tokens.push({ kind: "punct", value: char, ...(control ? { regexAfter: true } : {}) });
      index++;
      continue;
    } else if (char === "[") {
      bracketDepth++;
    } else if (char === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
    tokens.push({ kind: "punct", value: char });
    index++;
  }
  return tokens;
}

class ScriptAnalyzer {
  private readonly tokens: ScriptToken[];
  private readonly python: boolean;
  private pos = 0;
  private readonly bindings = new Map<string, ScriptValue>();
  private readonly targets = new Set<string | undefined>();
  private readonly result: ShellEditSummary = {};

  constructor(source: string, python: boolean) {
    this.python = python;
    this.tokens = python ? lexPython(source) : lexJavaScript(source);
  }

  private peek(offset = 0): ScriptToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private copy(value: ScriptValue): ScriptValue {
    return { ...value, ...(value.delta ? { delta: { ...value.delta } } : {}) };
  }

  private textValue(text?: string): ScriptValue {
    return { kind: "text", ...(text === undefined ? {} : { text }) };
  }

  private unknownValue(delta?: EditCount): ScriptValue {
    return { kind: "other", ...(delta ? { delta } : {}) };
  }

  private pathOf(value: ScriptValue | undefined): string | undefined {
    if (!value) return undefined;
    if (value.kind === "text" || value.kind === "path" || value.kind === "handle") return value.text;
    return undefined;
  }

  private recordTarget(path: string | undefined): void {
    if (path !== undefined && isIgnoredStdoutTarget(path)) return;
    this.targets.add(path);
  }

  private recordWrite(path: string | undefined, content: ScriptValue | undefined): void {
    if (path !== undefined && isIgnoredStdoutTarget(path)) return;
    this.targets.add(path);
    if (!content) return;
    if (content.delta) {
      if (content.delta.added !== undefined) this.result.added = (this.result.added ?? 0) + content.delta.added;
      if (content.delta.removed !== undefined) this.result.removed = (this.result.removed ?? 0) + content.delta.removed;
    }
    if (content.kind === "text" && content.text !== undefined && !content.delta) {
      count(this.result, "added", content.text);
    }
  }

  private resolveArg(args: CallArgs, index: number, ...names: string[]): ScriptValue | undefined {
    for (const name of names) {
      const named = args.named.get(name);
      if (named) return named;
    }
    return args.positional[index];
  }

  private replaceValue(receiver: ScriptValue, args: CallArgs): ScriptValue {
    const oldValue = this.resolveArg(args, 0, "old");
    const newValue = this.resolveArg(args, 1, "new");
    const removed = oldValue?.kind === "text" && oldValue.text !== undefined ? lineCount(oldValue.text) : undefined;
    const added = newValue?.kind === "text" && newValue.text !== undefined ? lineCount(newValue.text) : undefined;
    const replacement: EditCount = {
      ...(added === undefined ? {} : { added }),
      ...(removed === undefined ? {} : { removed }),
    };
    const delta = mergeCounts(receiver.delta, replacement);
    return { kind: "text", ...(delta ? { delta } : {}) };
  }

  private applyNamedCall(name: string, args: CallArgs): ScriptValue {
    const base = name.split(".").at(-1) ?? name;
    if (base === "Path" && (name === "Path" || name.endsWith(".Path"))) {
      return { kind: "path", text: this.pathOf(this.resolveArg(args, 0)) };
    }
    if (name === "open" && this.python) {
      const file = this.resolveArg(args, 0, "file");
      const modeValue = this.resolveArg(args, 1, "mode");
      const mode = modeValue?.kind === "text" ? modeValue.text : undefined;
      const path = this.pathOf(file);
      const writable = mode !== undefined ? /[wax+]/.test(mode) : modeValue === undefined ? false : undefined;
      if (mode !== undefined && /^[wax]/.test(mode.trim())) this.recordTarget(path);
      return { kind: "handle", ...(path === undefined ? {} : { text: path }), writable };
    }
    if ((name === "join" || /^[\w.]*path\.join$/.test(name)) && args.positional.every((arg) => arg.kind === "text" && arg.text !== undefined)) {
      return this.textValue(joinPathParts(args.positional.map((arg) => arg.text ?? ""), true));
    }
    if (base === "writeFileSync" || base === "writeFile" || base === "appendFileSync" || base === "appendFile") {
      const file = this.resolveArg(args, 0);
      const data = this.resolveArg(args, 1);
      this.recordWrite(this.pathOf(file), data);
      return { kind: "other" };
    }
    if (base === "readFileSync" || base === "readFile" || base === "read_text" || base === "read_bytes") {
      return this.textValue();
    }
    return this.unknownValue();
  }

  private applyMember(receiver: ScriptValue, property: string, args: CallArgs): ScriptValue {
    if (property === "replace" || property === "replaceAll") {
      if (receiver.kind === "path") return this.unknownValue(receiver.delta);
      return this.replaceValue(receiver, args);
    }
    if (property === "write_text" || property === "write_bytes") {
      this.recordWrite(this.pathOf(receiver), this.resolveArg(args, 0, "data"));
      return this.unknownValue(receiver.delta);
    }
    if (property === "open" && this.python && receiver.kind === "path") {
      const modeValue = this.resolveArg(args, 0, "mode");
      const mode = modeValue?.kind === "text" ? modeValue.text : undefined;
      const writable = mode !== undefined ? /[wax+]/.test(mode) : modeValue === undefined ? false : undefined;
      if (mode !== undefined && /^[wax]/.test(mode.trim())) this.recordTarget(receiver.text);
      return {
        kind: "handle",
        ...(receiver.text === undefined ? {} : { text: receiver.text }),
        writable,
      };
    }
    if (this.python && property === "joinpath" && receiver.kind === "path") {
      if (receiver.text === undefined || args.positional.some((arg) => arg.kind !== "text" || arg.text === undefined)) {
        return { kind: "path" };
      }
      const parts = [receiver.text, ...args.positional.map((arg) => arg.text ?? "")];
      return { kind: "path", text: joinPathParts(parts, true) };
    }
    if (property === "read_text" || property === "read_bytes" || property === "read") {
      return this.textValue();
    }
    if (property === "write") {
      if (receiver.kind === "handle" && receiver.writable !== false) {
        this.recordWrite(receiver.text, this.resolveArg(args, 0));
      }
      return this.unknownValue(receiver.delta);
    }
    if (receiver.kind === "ref" && receiver.refName !== undefined) {
      return this.applyNamedCall(`${receiver.refName}.${property}`, args);
    }
    return this.applyNamedCall(property, args);
  }

  private applyCall(value: ScriptValue, args: CallArgs): ScriptValue {
    if (value.kind === "ref" && value.refName !== undefined) return this.applyNamedCall(value.refName, args);
    return this.unknownValue(value.delta);
  }

  private skipBalanced(open: string, close: string): void {
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (!token) break;
      if (token.kind === "punct" && token.value === open) depth++;
      if (token.kind === "punct" && token.value === close) {
        depth--;
        this.pos++;
        if (depth <= 0) return;
        continue;
      }
      this.pos++;
    }
  }

  private consumeArgumentTail(stops: Set<string>): void {
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "newline" && depth === 0) break;
      if (token.kind === "punct") {
        if (depth === 0 && (stops.has(token.value) || token.value === ")")) break;
        if (token.value === "(" || token.value === "[" || token.value === "{") depth++;
        else if (token.value === ")" || token.value === "]" || token.value === "}") {
          if (depth === 0) break;
          depth--;
        }
      }
      this.pos++;
    }
  }

  private parseArgumentValue(stops: Set<string>): ScriptValue {
    const value = this.parseExpression(stops);
    const next = this.peek();
    if (next && !(next.kind === "punct" && (next.value === "," || next.value === ")")) && next.kind !== "newline") {
      this.consumeArgumentTail(stops);
      return this.unknownValue(value.delta);
    }
    return value;
  }

  private parseArgs(): CallArgs {
    const positional: ScriptValue[] = [];
    const named = new Map<string, ScriptValue>();
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "newline") { this.pos++; continue; }
      if (token.kind === "punct" && token.value === ")") { this.pos++; break; }
      if (token.kind === "punct" && token.value === ",") { this.pos++; continue; }
      if (this.python && token.kind === "id" && this.peek(1)?.kind === "punct" && this.peek(1)?.value === "=") {
        const name = token.value;
        this.pos += 2;
        const value = this.parseArgumentValue(ARG_STOP);
        named.set(name, value);
        const next = this.peek();
        if (next?.kind === "punct" && next.value === ",") { this.pos++; continue; }
        if (next?.kind === "punct" && next.value === ")") { this.pos++; break; }
        if (next?.kind === "newline") { this.pos++; continue; }
        continue;
      }
      positional.push(this.parseArgumentValue(ARG_STOP));
    }
    return { positional, named };
  }

  private parseTuple(stops: Set<string>): ScriptValue[] {
    const values: ScriptValue[] = [];
    if (stops.has(this.peek()?.value ?? "")) return values;
    while (this.pos < this.tokens.length) {
      while (this.peek()?.kind === "newline") this.pos++;
      const token = this.peek();
      if (!token) break;
      if (token.kind === "punct" && stops.has(token.value)) break;
      values.push(this.parseExpression(RHS_STOP));
      const next = this.peek();
      if (next?.kind === "punct" && next.value === ",") { this.pos++; continue; }
      break;
    }
    return values;
  }

  private parsePrimary(): ScriptValue {
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (!token) break;
      if (token.kind === "id" &&
          (this.python ? PYTHON_PREFIX_KEYWORDS.has(token.value) : JS_PREFIX_KEYWORDS.has(token.value))) {
        this.pos++;
        continue;
      }
      if (token.kind === "punct" && PREFIX_PUNCT.has(token.value)) {
        this.pos++;
        continue;
      }
      break;
    }
    const token = this.peek();
    if (!token) return { kind: "other" };
    if (token.kind === "newline") return { kind: "other" };
    if (token.kind === "string") {
      const literals: (string | undefined)[] = [token.literal];
      this.pos++;
      if (this.python) {
        while (this.peek()?.kind === "string") {
          const next = this.tokens[this.pos];
          if (!next) break;
          literals.push(next.literal);
          this.pos++;
        }
      }
      if (literals.length > 1) {
        if (literals.some((literal) => literal === undefined)) return this.textValue();
        return this.textValue(literals.join(""));
      }
      return this.textValue(token.literal);
    }
    if (token.kind === "regex") {
      this.pos++;
      return this.textValue(token.literal);
    }
    if (token.kind === "number") {
      this.pos++;
      return this.textValue();
    }
    if (token.kind === "id") {
      this.pos++;
      if (token.value === "True" || token.value === "False" || token.value === "None" || token.value === "null" ||
          token.value === "undefined") return { kind: "other" };
      const binding = this.bindings.get(token.value);
      if (binding) return this.copy(binding);
      return { kind: "ref", refName: token.value };
    }
    if (token.value === "(") {
      this.pos++;
      if (this.peek()?.kind === "punct" && this.peek()?.value === ")") {
        this.pos++;
        return { kind: "other" };
      }
      const first = this.parseExpression(new Set([",", ")"]));
      if (this.peek()?.kind === "punct" && this.peek()?.value === ",") {
        let depth = 1;
        while (this.pos < this.tokens.length && depth > 0) {
          const current = this.tokens[this.pos];
          if (!current) break;
          if (current.kind === "punct" && current.value === "(") depth++;
          else if (current.kind === "punct" && current.value === ")") depth--;
          this.pos++;
        }
        return { kind: "other" };
      }
      if (this.peek()?.kind === "punct" && this.peek()?.value === ")") this.pos++;
      return first;
    }
    if (token.value === "[") {
      this.skipBalanced("[", "]");
      return { kind: "other" };
    }
    if (token.value === "{") {
      this.skipBalanced("{", "}");
      return { kind: "other" };
    }
    return { kind: "other" };
  }

  private parseExpression(stops: Set<string>): ScriptValue {
    let value = this.parsePrimary();
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (!token) break;
      if (token.kind === "newline") break;
      if (stops.has(token.value)) break;
      if (token.kind === "punct" && (token.value === "." || token.value === "?.")) {
        const propertyToken = this.peek(1);
        if (propertyToken?.kind === "id") {
          const property = propertyToken.value;
          this.pos += 2;
          if (this.peek()?.kind === "punct" && this.peek()?.value === "(") {
            this.pos++;
            const args = this.parseArgs();
            value = this.applyMember(value, property, args);
          } else if (this.python && property === "parent" && value.kind === "path" && value.text !== undefined) {
            const trimmed = value.text.replace(/\/+$/, "");
            const slash = trimmed.lastIndexOf("/");
            value = { kind: "path", text: slash < 0 ? "." : slash === 0 ? "/" : trimmed.slice(0, slash) };
          } else {
            value = value.kind === "ref" && value.refName !== undefined
              ? { kind: "ref", refName: `${value.refName}.${property}` }
              : this.unknownValue(value.delta);
          }
          continue;
        }
        this.pos++;
        continue;
      }
      if (token.kind === "punct" && token.value === "(") {
        this.pos++;
        const args = this.parseArgs();
        value = this.applyCall(value, args);
        continue;
      }
      if (token.kind === "punct" && token.value === "[") {
        this.skipBalanced("[", "]");
        value = this.unknownValue(value.delta);
        continue;
      }
      if (token.kind === "punct" && (token.value === "++" || token.value === "--")) {
        this.pos++;
        continue;
      }
      if (token.kind === "punct" && token.value === "=" && !this.python) {
        this.pos++;
        const right = this.parseExpression(stops);
        if (value.kind === "ref" && value.refName !== undefined) this.bindings.set(value.refName, right);
        value = right;
        continue;
      }
      if (token.kind === "punct" && token.value === ":=" && this.python) {
        this.pos++;
        const right = this.parseExpression(stops);
        if (value.kind === "ref" && value.refName !== undefined) this.bindings.set(value.refName, right);
        value = right;
        continue;
      }
      if (!this.python && token.kind === "string" && token.template === true &&
          value.kind === "ref" && value.refName === "String.raw") {
        this.pos++;
        value = token.literal !== undefined ? this.textValue(token.value) : this.textValue();
        continue;
      }
      if ((token.kind === "punct" && BINARY_OPERATORS.has(token.value)) ||
          (token.kind === "id" && WORD_OPERATORS.has(token.value)) ||
          (token.kind === "punct" && token.value === "?")) {
        const op = token.value;
        this.pos++;
        if (stops.has(op)) break;
        const right = this.parseExpression(stops);
        if (op === "+" && value.kind === "text" && right.kind === "text" &&
            value.text !== undefined && right.text !== undefined && !value.delta && !right.delta) {
          value = this.textValue(value.text + right.text);
        } else if (this.python && op === "/" && value.kind === "path" && value.text !== undefined &&
            right.kind === "text" && right.text !== undefined && !value.delta && !right.delta) {
          value = { kind: "path", text: joinPathParts([value.text, right.text], true) };
        } else {
          const delta = mergeCounts(value.delta, right.delta);
          value = this.unknownValue(delta);
        }
        continue;
      }
      break;
    }
    return value;
  }

  private parseWith(): void {
    this.pos++;
    let parenthesized = false;
    if (this.peek()?.kind === "punct" && this.peek()?.value === "(") {
      parenthesized = true;
      this.pos++;
    }
    while (this.pos < this.tokens.length) {
      while (this.peek()?.kind === "newline") this.pos++;
      if (parenthesized && this.peek()?.kind === "punct" && this.peek()?.value === ")") {
        this.pos++;
        break;
      }
      if (!parenthesized && this.peek()?.kind === "punct" && this.peek()?.value === ":") break;
      const value = this.parseExpression(WITH_STOP);
      if (this.peek()?.kind === "id" && this.peek()?.value === "as") {
        this.pos++;
        const alias = this.peek();
        if (alias?.kind === "id") {
          this.bindings.set(alias.value, this.copy(value));
          this.pos++;
        }
      }
      if (this.peek()?.kind === "punct" && this.peek()?.value === ",") {
        this.pos++;
        continue;
      }
      if (parenthesized && this.peek()?.kind === "punct" && this.peek()?.value === ")") {
        this.pos++;
        break;
      }
      break;
    }
    if (this.peek()?.kind === "punct" && this.peek()?.value === ":") this.pos++;
  }

  private scanStatementEnd(start: number): number {
    let depth = 0;
    let index = start;
    while (index < this.tokens.length) {
      const token = this.tokens[index];
      if (!token) break;
      if (token.kind === "newline" && depth === 0) break;
      if (token.kind === "punct") {
        if (depth === 0 && (token.value === ";" || token.value === "}")) break;
        if (token.value === "(" || token.value === "[" || token.value === "{") depth++;
        else if (token.value === ")" || token.value === "]" || token.value === "}") {
          if (depth === 0) break;
          depth--;
        }
      }
      index++;
    }
    return index;
  }

  private parseTargetSegment(start: number, end: number): { names: (string | undefined)[]; tuple: boolean } {
    let segmentStart = start;
    let segmentEnd = end;
    while (segmentStart < segmentEnd) {
      const token = this.tokens[segmentStart];
      if (token?.kind === "punct" && (token.value === "(" || token.value === "[")) { segmentStart++; continue; }
      break;
    }
    while (segmentEnd > segmentStart) {
      const token = this.tokens[segmentEnd - 1];
      if (token?.kind === "punct" && (token.value === ")" || token.value === "]")) { segmentEnd--; continue; }
      break;
    }
    if (this.python) {
      let depth = 0;
      for (let i = segmentStart; i < segmentEnd; i++) {
        const token = this.tokens[i];
        if (!token) continue;
        if (token.kind === "punct" && (token.value === "(" || token.value === "[" || token.value === "{")) depth++;
        else if (token.kind === "punct" && (token.value === ")" || token.value === "]" || token.value === "}")) depth--;
        else if (token.kind === "punct" && token.value === ":" && depth === 0) {
          segmentEnd = i;
          break;
        }
      }
    }
    const names: (string | undefined)[] = [];
    let tuple = false;
    let depth = 0;
    let itemStart = segmentStart;
    const pushItem = (from: number, to: number) => {
      let cursor = from;
      while (cursor < to) {
        const token = this.tokens[cursor];
        if (!token) break;
        if (token.kind === "punct" && (token.value === "(" || token.value === "[")) { cursor++; continue; }
        break;
      }
      if (cursor < to && this.tokens[cursor]?.kind === "punct" && this.tokens[cursor]?.value === "*") {
        names.push(undefined);
        return;
      }
      const token = this.tokens[cursor];
      if (cursor + 1 === to && token?.kind === "id") names.push(token.value);
      else names.push(undefined);
    };
    for (let i = segmentStart; i < segmentEnd; i++) {
      const token = this.tokens[i];
      if (!token) continue;
      if (token.kind === "punct" && (token.value === "(" || token.value === "[" || token.value === "{")) depth++;
      else if (token.kind === "punct" && (token.value === ")" || token.value === "]" || token.value === "}")) depth--;
      else if (token.kind === "punct" && token.value === "," && depth === 0) {
        tuple = true;
        pushItem(itemStart, i);
        itemStart = i + 1;
      }
    }
    pushItem(itemStart, segmentEnd);
    return { names, tuple };
  }

  private bindTarget(segment: { names: (string | undefined)[]; tuple: boolean }, values: ScriptValue[]): void {
    const names = segment.names;
    if (names.length === 1 && !segment.tuple) {
      const name = names[0];
      if (name !== undefined) {
        if (values.length === 1) this.bindings.set(name, values[0] ?? { kind: "other" });
        else this.bindings.set(name, { kind: "other" });
      }
      return;
    }
    if (names.some((name) => name === undefined) || names.length !== values.length) {
      for (const name of names) {
        if (name !== undefined) this.bindings.set(name, { kind: "other" });
      }
      return;
    }
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (name !== undefined) this.bindings.set(name, values[i] ?? { kind: "other" });
    }
  }

  private tryParseAssignment(): boolean {
    const start = this.pos;
    const statementEnd = this.scanStatementEnd(start);
    const ops: { index: number; op: string }[] = [];
    let depth = 0;
    for (let i = start; i < statementEnd; i++) {
      const token = this.tokens[i];
      if (!token) continue;
      if (token.kind === "punct" && (token.value === "(" || token.value === "[" || token.value === "{")) depth++;
      else if (token.kind === "punct" && (token.value === ")" || token.value === "]" || token.value === "}")) depth = Math.max(0, depth - 1);
      else if (depth === 0 && token.kind === "punct" && ASSIGNMENT_OPERATORS.has(token.value)) {
        ops.push({ index: i, op: token.value });
      }
    }
    if (ops.length === 0) return false;
    const first = ops[0];
    if (!first) return false;
    if (first.op !== "=") {
      if (ops.length > 1 || first.index !== start + 1) return false;
      const nameToken = this.tokens[start];
      if (nameToken?.kind !== "id") return false;
      this.pos = first.index + 1;
      const values = this.parseTuple(new Set(["\n", ";"]));
      const rhs: ScriptValue = values.length === 1 ? values[0] ?? { kind: "other" } : { kind: "other" };
      const previous = this.bindings.get(nameToken.value);
      if (first.op === "+=" && previous?.kind === "text" && previous.text !== undefined &&
          rhs.kind === "text" && rhs.text !== undefined && !previous.delta && !rhs.delta) {
        this.bindings.set(nameToken.value, this.textValue(previous.text + rhs.text));
      } else if (this.python && first.op === "/=" && previous?.kind === "path" && previous.text !== undefined &&
          rhs.kind === "text" && rhs.text !== undefined && !previous.delta && !rhs.delta) {
        this.bindings.set(nameToken.value, { kind: "path", text: joinPathParts([previous.text, rhs.text], true) });
      } else {
        const delta = mergeCounts(previous?.delta, rhs.delta);
        this.bindings.set(nameToken.value, { kind: "text", ...(delta ? { delta } : {}) });
      }
      this.consumeToStatementEnd();
      return true;
    }
    const targetSegments: { names: (string | undefined)[]; tuple: boolean }[] = [];
    let segmentStart = start;
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      if (!op) continue;
      targetSegments.push(this.parseTargetSegment(segmentStart, op.index));
      segmentStart = op.index + 1;
    }
    const last = ops.at(-1);
    if (!last) return false;
    this.pos = last.index + 1;
    const rhsValues = this.python ? this.parseTuple(new Set(["\n", ";"])) : (() => {
      const single = this.parseExpression(new Set(["\n", ";"]));
      let sawComma = false;
      while (this.peek()?.kind === "punct" && this.peek()?.value === ",") {
        sawComma = true;
        this.pos++;
        this.parseExpression(new Set([",", "\n", ";"]));
      }
      return sawComma ? [{ kind: "other" as const }] : [single];
    })();
    const values = rhsValues.length === 0 ? [{ kind: "other" as const }] : rhsValues;
    for (const segment of targetSegments) {
      this.bindTarget(segment, values);
    }
    this.consumeToStatementEnd();
    return true;
  }

  private consumeToStatementEnd(): void {
    const end = this.scanStatementEnd(this.pos);
    if (this.pos < end) this.pos = end;
  }

  private parseJsDeclaration(): void {
    this.pos++;
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "punct" && (token.value === "{" || token.value === "[")) {
        this.skipBalanced(token.value, token.value === "{" ? "}" : "]");
      } else if (token.kind === "id") {
        const name = token.value;
        this.pos++;
        if (this.peek()?.kind === "punct" && this.peek()?.value === "=") {
          this.pos++;
          const value = this.parseExpression(new Set([",", ";", "\n"]));
          this.bindings.set(name, value);
        } else {
          this.bindings.set(name, { kind: "other" });
        }
      } else {
        break;
      }
      if (this.peek()?.kind === "punct" && this.peek()?.value === ",") { this.pos++; continue; }
      break;
    }
  }

  run(): ShellEditSummary | undefined {
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "newline") { this.pos++; continue; }
      if (token.kind === "punct" && (token.value === ";" || token.value === "{" || token.value === "}" || token.value === ":")) {
        this.pos++;
        continue;
      }
      if (this.python && token.kind === "id" && token.value === "with") {
        this.parseWith();
        continue;
      }
      if (!this.python && token.kind === "id" && (token.value === "const" || token.value === "let" || token.value === "var")) {
        this.parseJsDeclaration();
        continue;
      }
      if (token.kind === "id" || (token.kind === "punct" && (token.value === "(" || token.value === "["))) {
        if (this.tryParseAssignment()) continue;
      }
      const before = this.pos;
      this.parseExpression(STATEMENT_STOP);
      if (this.pos === before) this.pos++;
    }
    if (this.targets.size === 0) return undefined;
    const path = onlyPath(this.targets);
    return path === undefined ? { ...this.result } : { ...this.result, path };
  }
}

function hasWriteApi(source: string): boolean {
  return source.includes("open") || source.includes("write") || source.includes("append");
}

function scriptSummary(source: string, python: boolean): ShellEditSummary | undefined {
  if (!hasWriteApi(source)) return undefined;
  return new ScriptAnalyzer(source, python).run();
}

interface SedShared {
  lastRegex?: string;
}

interface SedParseResult {
  edits: EditCount[];
  sawCommand: boolean;
}

function sedScanPart(
  script: string,
  start: number,
  delimiter: string,
): { text: string; next: number } | undefined {
  let index = start;
  let text = "";
  while (index < script.length) {
    const ch = script[index] ?? "";
    if (ch === "\\") {
      if (index + 1 >= script.length) return undefined;
      text += ch + (script[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (ch === delimiter) return { text, next: index + 1 };
    if (ch === "\n") return undefined;
    text += ch;
    index++;
  }
  return undefined;
}

function sedScanAddress(script: string, start: number, shared: SedShared): number | undefined {
  let index = start;
  while (index < script.length && (script[index] === " " || script[index] === "\t")) index++;
  const ch = script[index];
  if (ch === undefined) return undefined;
  if (ch === "$") return index + 1;
  if (ch >= "0" && ch <= "9") {
    index++;
    while (index < script.length && (script[index] ?? "") >= "0" && (script[index] ?? "") <= "9") index++;
    if (script[index] === "~") {
      let cursor = index + 1;
      if (cursor < script.length && (script[cursor] ?? "") >= "0" && (script[cursor] ?? "") <= "9") {
        cursor++;
        while (cursor < script.length && (script[cursor] ?? "") >= "0" && (script[cursor] ?? "") <= "9") cursor++;
        index = cursor;
      }
    }
    return index;
  }
  if (ch === "/") {
    const part = sedScanPart(script, index + 1, "/");
    if (!part) return undefined;
    shared.lastRegex = part.text;
    return part.next;
  }
  if (ch === "\\") {
    const delimiter = script[index + 1];
    if (delimiter === undefined || delimiter === "\n") return undefined;
    const part = sedScanPart(script, index + 2, delimiter);
    if (!part) return undefined;
    shared.lastRegex = part.text;
    return part.next;
  }
  return undefined;
}

function sedRegexLineCount(pattern: string): number | undefined {
  let out = "";
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index] ?? "";
    if (ch === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) return undefined;
      if (next >= "1" && next <= "9") return undefined;
      out += ch + next;
      index += 2;
      continue;
    }
    if (".*+?(){}^$|[]".includes(ch)) return undefined;
    out += ch;
    index++;
  }
  const decoded = decodeSedReplacement(out);
  if (decoded === undefined) return undefined;
  return lineCount(decoded);
}

function sedReplacementLiteral(text: string): string | undefined {
  let index = 0;
  while (index < text.length) {
    const ch = text[index] ?? "";
    if (ch === "\\") {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      if (next >= "1" && next <= "9") return undefined;
      index += 2;
      continue;
    }
    if (ch === "&") return undefined;
    index++;
  }
  return decodeSedReplacement(text);
}

function mergeEditCounts(total: EditCount, part: EditCount): void {
  if (part.added !== undefined) total.added = (total.added ?? 0) + part.added;
  if (part.removed !== undefined) total.removed = (total.removed ?? 0) + part.removed;
}

function parseSedScript(
  script: string,
  start: number,
  shared: SedShared,
  top: boolean,
): { edits: EditCount[]; sawCommand: boolean; next: number; closed: boolean } | undefined {
  const edits: EditCount[] = [];
  let sawCommand = false;
  let index = start;
  const skipLine = () => {
    while (index < script.length) {
      const ch = script[index] ?? "";
      if (ch === "\\" && script[index + 1] === "\n") { index += 2; continue; }
      if (ch === "\n") break;
      index++;
    }
  };
  while (index < script.length) {
    while (index < script.length && (script[index] === " " || script[index] === "\t")) index++;
    if (index >= script.length) break;
    const lead = script[index] ?? "";
    if (lead === ";") { index++; continue; }
    if (lead === "\n") { index++; continue; }
    if (lead === "#") { skipLine(); continue; }
    if (lead === "}") {
      if (top) return undefined;
      return { edits, sawCommand, next: index, closed: true };
    }
    let cursor = index;
    if (lead !== "{" && lead !== "s" && lead !== "y" && lead !== "d" && lead !== "p" && lead !== "q" && lead !== "=" &&
        lead !== "n" && lead !== "N" && lead !== "g" && lead !== "G" && lead !== "h" && lead !== "H" && lead !== "x" &&
        lead !== "D" && lead !== "P" && lead !== "l" && lead !== "Q" && lead !== "F" && lead !== "z" && lead !== "e" &&
        lead !== "a" && lead !== "i" && lead !== "c" && lead !== "r" && lead !== "R" && lead !== "w" && lead !== "W" &&
        lead !== ":" && lead !== "b" && lead !== "t" && lead !== "T" && lead !== "v") {
      const firstAddress = sedScanAddress(script, cursor, shared);
      if (firstAddress === undefined) return undefined;
      cursor = firstAddress;
      while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) cursor++;
      if (script[cursor] === ",") {
        cursor++;
        const secondAddress = sedScanAddress(script, cursor, shared);
        if (secondAddress === undefined) return undefined;
        cursor = secondAddress;
        while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) cursor++;
      }
      while (script[cursor] === "!") {
        cursor++;
        while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) cursor++;
      }
    }
    const char = script[cursor];
    if (char === undefined) return undefined;
    if (char === "{") {
      sawCommand = true;
      const block = parseSedScript(script, cursor + 1, shared, false);
      if (!block || !block.closed) return undefined;
      edits.push(...block.edits);
      sawCommand ||= block.sawCommand;
      index = block.next;
      if (script[index] !== "}") return undefined;
      index++;
      continue;
    }
    if (char === "#") { index = cursor; skipLine(); continue; }
    if (char === "s") {
      const pos = cursor + 1;
      const delimiter = script[pos];
      if (delimiter === undefined || delimiter === "\n" || delimiter === "\\") return undefined;
      const pattern = sedScanPart(script, pos + 1, delimiter);
      if (!pattern) return undefined;
      const replacement = sedScanPart(script, pattern.next, delimiter);
      if (!replacement) return undefined;
      let flagsEnd = replacement.next;
      let flags = "";
      let writeFileFlag = false;
      while (flagsEnd < script.length) {
        const ch = script[flagsEnd] ?? "";
        if (ch === "w" || ch === "W") {
          writeFileFlag = true;
          flagsEnd++;
          break;
        }
        if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
          flags += ch;
          flagsEnd++;
          continue;
        }
        if (ch >= "0" && ch <= "9") { flagsEnd++; continue; }
        break;
      }
      let effectivePattern = pattern.text;
      if (effectivePattern === "") {
        if (shared.lastRegex === undefined) return undefined;
        effectivePattern = shared.lastRegex;
      } else {
        shared.lastRegex = effectivePattern;
      }
      sawCommand = true;
      const edit: EditCount = {};
      const removed = sedRegexLineCount(effectivePattern);
      if (removed !== undefined) edit.removed = removed;
      if (!flags.includes("e")) {
        const literal = sedReplacementLiteral(replacement.text);
        if (literal !== undefined) edit.added = lineCount(literal);
      }
      edits.push(edit);
      index = flagsEnd;
      if (writeFileFlag) skipLine();
      continue;
    }
    if (char === "y") {
      const pos = cursor + 1;
      const delimiter = script[pos];
      if (delimiter === undefined || delimiter === "\n" || delimiter === "\\") return undefined;
      const first = sedScanPart(script, pos + 1, delimiter);
      if (!first) return undefined;
      const second = sedScanPart(script, first.next, delimiter);
      if (!second) return undefined;
      let posEnd = second.next;
      while (posEnd < script.length && /[A-Za-z]/.test(script[posEnd] ?? "")) posEnd++;
      sawCommand = true;
      index = posEnd;
      continue;
    }
    if (char === "a" || char === "i" || char === "c" || char === "r" || char === "R" || char === "w" || char === "W" ||
        char === ":" || char === "b" || char === "t" || char === "T" || char === "e" || char === "v") {
      sawCommand = true;
      index = cursor + 1;
      skipLine();
      continue;
    }
    if ("dpqnNgGhHxDPlQFz=".includes(char)) {
      sawCommand = true;
      index = cursor + 1;
      continue;
    }
    return undefined;
  }
  if (!top) return { edits, sawCommand, next: index, closed: false };
  return { edits, sawCommand, next: index, closed: false };
}

function parseSedExpressions(expressions: string[]): SedParseResult | undefined {
  const shared: SedShared = {};
  const edits: EditCount[] = [];
  let sawCommand = false;
  for (const expression of expressions) {
    const parsed = parseSedScript(expression, 0, shared, true);
    if (!parsed || parsed.closed) return undefined;
    edits.push(...parsed.edits);
    sawCommand ||= parsed.sawCommand;
  }
  return { edits, sawCommand };
}

interface PerlScanResult {
  edits: EditCount[];
  otherCode: boolean;
}

function perlPatternLineCount(pattern: string): number | undefined {
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index] ?? "";
    if (ch === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) return undefined;
      if ("123456789gkpPNRXK".includes(next)) return undefined;
      index += 2;
      continue;
    }
    if (".*+?(){}^$|[]@%".includes(ch)) return undefined;
    index++;
  }
  const decoded = decodePerlReplacement(pattern);
  if (decoded === undefined) return undefined;
  return lineCount(decoded);
}

function perlReplacementLiteral(text: string): string | undefined {
  let index = 0;
  while (index < text.length) {
    const ch = text[index] ?? "";
    if (ch === "\\") {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      if ((next >= "1" && next <= "9") || "gkNluLUEFQ".includes(next)) return undefined;
      index += 2;
      continue;
    }
    if (ch === "$" || ch === "@" || ch === "`") return undefined;
    index++;
  }
  return decodePerlReplacement(text);
}

function perlReadDelimited(
  code: string,
  start: number,
  opener: string,
  closer: string,
  paired: boolean,
): { text: string; next: number } | undefined {
  let index = start;
  let depth = 1;
  const bodyStart = start;
  while (index < code.length) {
    const ch = code[index] ?? "";
    if (ch === "\\") {
      if (index + 1 >= code.length) return undefined;
      index += 2;
      continue;
    }
    if (ch === closer) {
      depth--;
      if (depth === 0) return { text: code.slice(bodyStart, index), next: index + 1 };
      index++;
      continue;
    }
    if (paired && ch === opener) depth++;
    index++;
  }
  return undefined;
}

function scanPerlCode(code: string): PerlScanResult {
  const edits: EditCount[] = [];
  let otherCode = false;
  let lastPattern: string | undefined;
  let index = 0;
  const isWord = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_$@%]/.test(ch);
  const boundary = (at: number): boolean => at === 0 || !isWord(code[at - 1]);
  const skipQuoted = (quote: string, start: number): number => {
    let cursor = start + 1;
    while (cursor < code.length) {
      if (code[cursor] === "\\") { cursor += 2; continue; }
      if (code[cursor] === quote) return cursor + 1;
      cursor++;
    }
    return code.length;
  };
  while (index < code.length) {
    const ch = code[index] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";") { index++; continue; }
    if (ch === "#") {
      while (index < code.length && code[index] !== "\n") index++;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      otherCode = true;
      index = skipQuoted(ch, index);
      continue;
    }
    const quoteOp = /^(?:tr|qq|qw|qx|qr|q|m|s|y)/.exec(code.slice(index));
    if (quoteOp && boundary(index)) {
      const op = quoteOp[0];
      const afterOp = index + op.length;
      const nextChar = code[afterOp];
      if (nextChar === undefined || !/[A-Za-z0-9_$@%]/.test(nextChar)) {
        let delimiterPos = afterOp;
        while (delimiterPos < code.length && (code[delimiterPos] === " " || code[delimiterPos] === "\t")) delimiterPos++;
        const delimiter = code[delimiterPos];
        if (delimiter !== undefined && delimiter !== "\n" && delimiter !== "\\") {
          const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };
          const closerFor = (open: string): string => pairs[open] ?? open;
          const paired = closerFor(delimiter) !== delimiter;
          const first = perlReadDelimited(code, delimiterPos + 1, delimiter, closerFor(delimiter), paired);
          if (first) {
            if (op === "s" || op === "tr" || op === "y") {
              let replacementStart = first.next;
              if (paired) {
                while (replacementStart < code.length && (code[replacementStart] === " " || code[replacementStart] === "\t")) replacementStart++;
                if (code[replacementStart] !== delimiter) { index = first.next; otherCode = true; continue; }
                replacementStart++;
              }
              const replacement = perlReadDelimited(code, replacementStart, delimiter, closerFor(delimiter), paired);
              if (replacement) {
                let flagEnd = replacement.next;
                let flags = "";
                while (flagEnd < code.length && /[A-Za-z]/.test(code[flagEnd] ?? "")) {
                  flags += code[flagEnd];
                  flagEnd++;
                }
                if (op === "s") {
                  let pattern = first.text;
                  if (pattern === "") {
                    if (lastPattern !== undefined) pattern = lastPattern;
                  } else {
                    lastPattern = pattern;
                  }
                  if (!flags.includes("r")) {
                    const edit: EditCount = {};
                    const removed = perlPatternLineCount(pattern);
                    if (removed !== undefined) edit.removed = removed;
                    if (!flags.includes("e")) {
                      const literal = perlReplacementLiteral(replacement.text);
                      if (literal !== undefined) edit.added = lineCount(literal);
                    }
                    edits.push(edit);
                  }
                } else {
                  otherCode = true;
                }
                index = flagEnd;
                continue;
              }
            } else {
              if (op === "m") lastPattern = first.text;
              otherCode = true;
              index = first.next;
              while (index < code.length && /[A-Za-z]/.test(code[index] ?? "")) index++;
              continue;
            }
          }
        }
      }
    }
    if (isWord(ch)) {
      otherCode = true;
      index++;
      while (index < code.length && isWord(code[index])) index++;
      continue;
    }
    otherCode = true;
    index++;
  }
  return { edits, otherCode };
}

function isAssignmentWord(raw: string): boolean {
  const literal = shellLiteral(raw) ?? raw;
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(literal);
}

function stripLeadingAssignments(words: WordToken[]): WordToken[] {
  let index = 0;
  while (index < words.length && isAssignmentWord(words[index]?.raw ?? "")) index++;
  return words.slice(index);
}

function unwrapWrappers(input: WordToken[]): WordToken[] {
  let words = stripLeadingAssignments(input);
  const prefixWords = new Set(["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until", "for", "case", "esac"]);
  let guard = 0;
  while (words.length > 0 && guard++ < 64) {
    const first = words[0];
    if (!first) break;
    const literal = shellLiteral(first.raw);
    if ((literal !== undefined && prefixWords.has(literal)) || first.raw === "{" || first.raw === "}") {
      words = stripLeadingAssignments(words.slice(1));
      continue;
    }
    const name = literal?.split("/").at(-1) ?? "";
    if (name === "builtin") {
      words = stripLeadingAssignments(words.slice(1));
      continue;
    }
    if (name === "command") {
      let index = 1;
      let readOnly = false;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (!arg.startsWith("-") || arg === "-") break;
        if (arg.includes("v") || arg.includes("V")) readOnly = true;
        index++;
      }
      if (readOnly) return [];
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "exec") {
      let index = 1;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (!arg.startsWith("-") || arg === "-") break;
        if (arg === "-a") { index += 2; continue; }
        index++;
      }
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "time") {
      let index = 1;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (!arg.startsWith("-") || arg === "-") break;
        index++;
      }
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "nohup") {
      let index = 1;
      if (shellLiteral(words[index]?.raw ?? "") === "--") index++;
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "nice") {
      let index = 1;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (arg === "-n" || arg === "--adjustment") { index += 2; continue; }
        if (arg.startsWith("--adjustment=")) { index++; continue; }
        if (arg.startsWith("-n") && arg.length > 2) { index++; continue; }
        if (/^-\d+$/.test(arg)) { index++; continue; }
        if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) { index++; continue; }
        if (!arg.startsWith("-") || arg === "-") break;
        index++;
      }
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "stdbuf") {
      let index = 1;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (arg === "-i" || arg === "-o" || arg === "-e") { index += 2; continue; }
        if (/^-[ioe].+/.test(arg) || arg.startsWith("--input=") || arg.startsWith("--output=") || arg.startsWith("--error=")) {
          index++;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") { index++; continue; }
        break;
      }
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "timeout") {
      let index = 1;
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (arg === "-k" || arg === "-s" || arg === "--kill-after" || arg === "--signal") { index += 2; continue; }
        if (arg.startsWith("--kill-after=") || arg.startsWith("--signal=") || arg === "--preserve-status" ||
            arg === "--foreground" || arg === "--verbose") { index++; continue; }
        if (arg.startsWith("-") && arg !== "-") { index++; continue; }
        break;
      }
      if (index < words.length) index++;
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "sudo") {
      let index = 1;
      const withArgument = new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-T", "-U", "-R", "-a"]);
      while (index < words.length) {
        const arg = shellLiteral(words[index]?.raw ?? "");
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (withArgument.has(arg)) { index += 2; continue; }
        if (arg.startsWith("--user=") || arg.startsWith("--group=") || arg.startsWith("--host=") ||
            arg.startsWith("--prompt=") || arg.startsWith("--close-from=") || arg.startsWith("--chdir=") ||
            arg.startsWith("--role=") || arg.startsWith("--type=") || arg.startsWith("--command-timeout=") ||
            arg.startsWith("--other-user=") || arg.startsWith("--chroot=")) { index++; continue; }
        if (arg.startsWith("-") && arg !== "-" && !arg.startsWith("--")) {
          const cluster = arg.slice(1);
          let needsSeparateArg = false;
          for (let ci = 0; ci < cluster.length; ci++) {
            const flag = `-${cluster[ci] ?? ""}`;
            if (!withArgument.has(flag)) continue;
            if (ci === cluster.length - 1) needsSeparateArg = true;
            break;
          }
          index += needsSeparateArg ? 2 : 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") { index++; continue; }
        break;
      }
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    if (name === "env") {
      let index = 1;
      let bail = false;
      while (index < words.length) {
        const raw = words[index]?.raw ?? "";
        const arg = shellLiteral(raw);
        if (arg === undefined) break;
        if (arg === "--") { index++; break; }
        if (arg === "--ignore-environment" || arg === "--null" || arg === "--debug" || arg === "-i" || arg === "-0" ||
            arg === "-v") { index++; continue; }
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") { index += 2; continue; }
        if (arg.startsWith("--unset=") || arg.startsWith("--chdir=")) { index++; continue; }
        if (arg === "-S" || arg === "--split-string" || arg.startsWith("--split-string=")) {
          if (arg === "-S" || arg === "--split-string") index++;
          index++;
          bail = true;
          break;
        }
        if (arg.startsWith("-") && arg !== "-" && !isAssignmentWord(raw)) { index++; continue; }
        if (isAssignmentWord(raw)) { index++; continue; }
        break;
      }
      if (bail) return [];
      words = stripLeadingAssignments(words.slice(index));
      continue;
    }
    break;
  }
  return stripLeadingAssignments(words);
}

const PATCH_HEADER_PREFIXES = ["*** Update File: ", "*** Add File: ", "*** Delete File: "];

function patchSummary(patch: string | undefined): ShellEditSummary {
  if (patch === undefined || !patch.startsWith("*** Begin Patch")) return {};
  const result: ShellEditSummary = {};
  let pathCount = 0;
  let singlePath: string | undefined;
  let lineStart = 0;
  while (lineStart < patch.length) {
    let lineEnd = lineStart;
    while (lineEnd < patch.length) {
      const code = patch.charCodeAt(lineEnd);
      if (code === 10 || code === 13 || code === 8232 || code === 8233) break;
      lineEnd++;
    }
    if (patch.charCodeAt(lineStart) === 43) {
      result.added = (result.added ?? 0) + 1;
    } else if (patch.charCodeAt(lineStart) === 45) {
      result.removed = (result.removed ?? 0) + 1;
    } else if (patch.startsWith("*** ", lineStart)) {
      for (const prefix of PATCH_HEADER_PREFIXES) {
        if (patch.startsWith(prefix, lineStart) && lineStart + prefix.length < lineEnd) {
          pathCount++;
          singlePath = patch.slice(lineStart + prefix.length, lineEnd);
          break;
        }
      }
    }
    if (lineEnd >= patch.length) break;
    const code = patch.charCodeAt(lineEnd);
    lineStart = lineEnd + (code === 13 && patch.charCodeAt(lineEnd + 1) === 10 ? 2 : 1);
  }
  if (pathCount === 1 && singlePath !== undefined) {
    return { path: singlePath.trim(), ...result };
  }
  return result;
}

interface StdinProgram {
  text?: string;
  expanded?: boolean;
  raw?: string;
}

function programFromStdinSource(stdin: StdinSource | undefined): StdinProgram | undefined {
  if (stdin === undefined) return undefined;
  if (stdin.kind === "heredoc") {
    const resolved = resolveHeredocBody(stdin.heredoc.body, stdin.heredoc.quoted);
    return {
      ...(resolved.text === undefined ? {} : { text: resolved.text }),
      ...(resolved.expanded ? { expanded: true } : {}),
      ...(stdin.heredoc.body === undefined ? {} : { raw: stdin.heredoc.body }),
    };
  }
  if (stdin.kind === "herestring") {
    const literal = expandShellWord(stdin.raw);
    if (literal !== undefined) return { text: `${literal}\n` };
    return { expanded: true, raw: stdin.raw };
  }
  if (stdin.kind === "pipe") {
    return stdin.content === undefined ? {} : { text: stdin.content };
  }
  if (stdin.kind === "file") {
    const text = processSubstitutionOutput(stdin.raw);
    return text === undefined ? undefined : { text };
  }
  return undefined;
}

function summarizeProgramSource(
  program: StdinProgram | undefined,
  python: boolean,
): ShellEditSummary | undefined {
  if (!program) return undefined;
  if (program.text !== undefined) return scriptSummary(program.text, python);
  if (program.expanded) {
    const raw = program.raw ?? "";
    return hasWriteApi(raw) ? {} : undefined;
  }
  return undefined;
}

function validatePythonFlag(ch: string): boolean {
  return "bBdEhiIOPqRsSuvVx".includes(ch);
}

function analyzePython(args: WordToken[], stdin: StdinSource | undefined): ShellEditSummary | undefined {
  let i = 0;
  let inlineSource: StdinProgram | undefined;
  let inlineSeen = false;
  let scriptWord: string | undefined;
  let moduleMode = false;
  let noExec = false;
  let endOptions = false;
  while (i < args.length) {
    const raw = args[i]?.raw ?? "";
    const decoded = shellLiteral(raw);
    if (!endOptions && decoded === "--") { endOptions = true; i++; continue; }
    if (!endOptions && decoded !== undefined && decoded.startsWith("-") && decoded !== "-") {
      if (decoded === "--version" || decoded === "--help" || decoded === "--help-env" || decoded === "--help-xoptions" || decoded === "--help-all") {
        noExec = true;
        i++;
        continue;
      }
      if (decoded.startsWith("--")) {
        const eq = decoded.indexOf("=");
        const name = decoded.slice(2, eq < 0 ? undefined : eq);
        if (name === "check-hash-based-pycs") {
          if (eq < 0) i++;
          i++;
          continue;
        }
        return undefined;
      }
      let cursor = 1;
      let stop = false;
      while (cursor < decoded.length) {
        const ch = decoded[cursor] ?? "";
        if (ch === "c" || ch === "m") {
          const rest = decoded.slice(cursor + 1);
          let argRaw = rest;
          let argLiteral: string | undefined = rest;
          if (rest === "") {
            i++;
            if (i >= args.length) return undefined;
            argRaw = args[i]?.raw ?? "";
            argLiteral = shellLiteral(argRaw);
          }
          if (ch === "c") {
            inlineSeen = true;
            inlineSource = argLiteral !== undefined
              ? { text: argLiteral }
              : { expanded: true, raw: argRaw };
          } else {
            moduleMode = true;
          }
          stop = true;
          break;
        }
        if (ch === "W" || ch === "X") {
          const rest = decoded.slice(cursor + 1);
          if (rest === "") i++;
          break;
        }
        if (ch === "V" || ch === "h" || ch === "?") {
          noExec = true;
          cursor++;
          continue;
        }
        if (validatePythonFlag(ch)) {
          cursor++;
          continue;
        }
        return undefined;
      }
      i++;
      if (stop) break;
      continue;
    }
    if (!endOptions && decoded !== undefined && decoded.startsWith("-") && decoded === "-") {
      scriptWord = raw;
      i++;
      break;
    }
    if (!endOptions && decoded === undefined && raw.startsWith("-") && raw !== "-") {
      if (raw.startsWith("-c")) {
        inlineSeen = true;
        const rest = raw.slice(2);
        inlineSource = rest === ""
          ? (() => {
              i++;
              if (i >= args.length) return undefined;
              const argRaw = args[i]?.raw ?? "";
              const literal = shellLiteral(argRaw);
              return literal !== undefined ? { text: literal } : { expanded: true, raw: argRaw };
            })()
          : { expanded: true, raw: rest };
        if (!inlineSource) return undefined;
        break;
      }
      return undefined;
    }
    scriptWord = raw;
    i++;
    break;
  }
  if (noExec) return undefined;
  if (!inlineSeen && moduleMode) return undefined;
  if (inlineSeen) {
    if (!inlineSource) return undefined;
    if (inlineSource.text !== undefined) return scriptSummary(inlineSource.text, true);
    const raw = inlineSource.raw ?? "";
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      const candidate = raw.slice(1, -1);
      if (scriptSummary(candidate, true) !== undefined) return {};
    }
    return undefined;
  }
  if (scriptWord !== undefined) {
    const literal = shellLiteral(scriptWord);
    if (literal === "-" || literal === "/dev/stdin" || literal === "/dev/fd/0" || literal === "/proc/self/fd/0") {
      return summarizeProgramSource(programFromStdinSource(stdin), true);
    }
    const substitutionText = processSubstitutionOutput(scriptWord);
    if (substitutionText !== undefined) return summarizeProgramSource({ text: substitutionText }, true);
    return undefined;
  }
  return summarizeProgramSource(programFromStdinSource(stdin), true);
}

function analyzeNode(args: WordToken[], stdin: StdinSource | undefined): ShellEditSummary | undefined {
  let i = 0;
  let inlineSource: StdinProgram | undefined;
  let inlineSeen = false;
  let printMode = false;
  let scriptWord: string | undefined;
  let noExec = false;
  let endOptions = false;
  const consumeInlineArg = (): boolean => {
    inlineSeen = true;
    i++;
    if (i >= args.length) return false;
    const argRaw = args[i]?.raw ?? "";
    const literal = shellLiteral(argRaw);
    if (literal !== undefined && literal.startsWith("-") && literal !== "-") return false;
    inlineSource = literal !== undefined ? { text: literal } : { expanded: true, raw: argRaw };
    return true;
  };
  while (i < args.length) {
    const raw = args[i]?.raw ?? "";
    const decoded = shellLiteral(raw);
    if (!endOptions && decoded === "--") { endOptions = true; i++; continue; }
    if (!endOptions && decoded !== undefined && decoded.startsWith("-") && decoded !== "-") {
      if (decoded.startsWith("--")) {
        const eq = decoded.indexOf("=");
        const name = decoded.slice(2, eq < 0 ? undefined : eq);
        const inline = eq < 0 ? undefined : decoded.slice(eq + 1);
        if (name === "eval") {
          if (inline !== undefined) {
            if (inline === "") return undefined;
            inlineSeen = true;
            inlineSource = { text: inline };
          } else if (!consumeInlineArg()) {
            return undefined;
          }
          i++;
          continue;
        }
        if (name === "print") {
          printMode = true;
          i++;
          continue;
        }
        if (name === "check" || name === "version" || name === "help") {
          noExec = true;
          i++;
          continue;
        }
        if (name === "require" || name === "import" || name === "loader" || name === "conditions" ||
            name === "env-file" || name === "title" || name === "input-type" || name === "inspect-port" ||
            name === "debug-port" || name === "watch-path" || name === "test-reporter" ||
            name === "test-reporter-destination" || name === "test-name-pattern" || name === "test-skip-pattern") {
          if (eq < 0) i++;
          i++;
          continue;
        }
        if (eq >= 0) { i++; continue; }
        if (name === "no-warnings" || name === "no-deprecation" || name === "no-color" || name === "trace-warnings" ||
            name === "experimental-fetch" || name === "experimental-websocket" || name === "experimental-vm-modules" ||
            name === "experimental-strip-types" || name === "experimental-transform-types" || name === "test" ||
            name === "watch" || name === "inspect" || name === "inspect-brk" ||
            name === "preserve-symlinks" || name === "preserve-symlinks-main" || name === "throw-deprecation" ||
            name === "pending-deprecation" || name === "zero-fill-buffers" || name === "abort-on-uncaught-exception") {
          i++;
          continue;
        }
        i++;
        continue;
      }
      if (decoded === "-e") {
        if (!consumeInlineArg()) return undefined;
        i++;
        continue;
      }
      if (decoded === "-pe") {
        printMode = true;
        if (!consumeInlineArg()) return undefined;
        i++;
        continue;
      }
      if (decoded === "-p") { printMode = true; i++; continue; }
      if (decoded === "-r" || decoded === "-C") { i += 2; continue; }
      if (decoded === "-i") { i++; continue; }
      if (decoded === "-c" || decoded === "-v" || decoded === "-h") { noExec = true; i++; continue; }
      return undefined;
    }
    if (!endOptions && decoded === undefined && raw.startsWith("-") && raw !== "-") return undefined;
    scriptWord = raw;
    i++;
    break;
  }
  if (noExec) return undefined;
  if (inlineSeen) {
    if (!inlineSource) return undefined;
    if (inlineSource.text !== undefined) return scriptSummary(inlineSource.text, false);
    const raw = inlineSource.raw ?? "";
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      const candidate = raw.slice(1, -1);
      if (scriptSummary(candidate, false) !== undefined) return {};
    }
    return undefined;
  }
  if (scriptWord !== undefined) {
    const literal = shellLiteral(scriptWord);
    if (printMode) {
      if (literal !== undefined) return scriptSummary(literal, false);
      return undefined;
    }
    if (literal === "-" || literal === "/dev/stdin" || literal === "/dev/fd/0" || literal === "/proc/self/fd/0") {
      return summarizeProgramSource(programFromStdinSource(stdin), false);
    }
    const substitutionText = processSubstitutionOutput(scriptWord);
    if (substitutionText !== undefined) return summarizeProgramSource({ text: substitutionText }, false);
    return undefined;
  }
  return summarizeProgramSource(programFromStdinSource(stdin), false);
}

function sedSummary(words: WordToken[]): ShellEditSummary | undefined {
  let inPlace = false;
  let expressionsFromOption = false;
  let expressionsFromFile = false;
  let unsupported = false;
  let endOptions = false;
  const expressions: string[] = [];
  const positional: WordToken[] = [];
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (!word) break;
    const raw = word.raw;
    const decoded = shellLiteral(raw);
    if (endOptions || decoded === "-" || (decoded !== undefined && !decoded.startsWith("-")) ||
        (decoded === undefined && !raw.startsWith("-"))) {
      positional.push(word);
      index++;
      continue;
    }
    if (decoded === undefined) {
      unsupported = true;
      index++;
      continue;
    }
    if (decoded === "--") { endOptions = true; index++; continue; }
    if (decoded.startsWith("--")) {
      const eq = decoded.indexOf("=");
      const name = decoded.slice(2, eq < 0 ? undefined : eq);
      const inline = eq < 0 ? undefined : decoded.slice(eq + 1);
      if (name === "in-place") {
        inPlace = true;
        index++;
        continue;
      }
      if (name === "expression") {
        expressionsFromOption = true;
        if (inline !== undefined) {
          expressions.push(inline);
        } else {
          index++;
          const next = words[index];
          if (!next) { unsupported = true; index++; continue; }
          const literal = shellLiteral(next.raw);
          if (literal === undefined) unsupported = true;
          else expressions.push(literal);
        }
        index++;
        continue;
      }
      if (name === "file") {
        expressionsFromOption = true;
        expressionsFromFile = true;
        if (inline === undefined) index++;
        index++;
        continue;
      }
      if (name === "line-length") {
        if (inline === undefined) index++;
        index++;
        continue;
      }
      index++;
      continue;
    }
    if (decoded.startsWith("-") && decoded.length > 1) {
      let cursor = 1;
      while (cursor < decoded.length) {
        const opt = decoded[cursor] ?? "";
        if (opt === "i") {
          inPlace = true;
          const suffix = decoded.slice(cursor + 1);
          if (suffix === "") {
            const next = words[index + 1];
            if (next !== undefined && shellLiteral(next.raw) === "") index++;
          }
          cursor = decoded.length;
          continue;
        }
        if (opt === "e" || opt === "f" || opt === "l") {
          const rest = decoded.slice(cursor + 1);
          let argument: string | undefined;
          if (rest !== "") {
            argument = rest;
          } else {
            index++;
            const next = words[index];
            argument = next === undefined ? undefined : shellLiteral(next.raw);
          }
          if (opt === "e") {
            expressionsFromOption = true;
            if (argument === undefined) unsupported = true;
            else expressions.push(argument);
          } else if (opt === "f") {
            expressionsFromOption = true;
            expressionsFromFile = true;
          }
          cursor = decoded.length;
          continue;
        }
        cursor++;
      }
      index++;
      continue;
    }
    positional.push(word);
    index++;
  }
  if (!inPlace) return undefined;
  if (!expressionsFromOption && positional.length > 0) {
    const scriptWord = positional.shift();
    if (scriptWord) {
      const literal = shellLiteral(scriptWord.raw);
      if (literal === undefined) unsupported = true;
      else expressions.push(literal);
    }
  }
  if (positional.length === 0) return undefined;
  const files = positional.map((word) => shellLiteral(word.raw));
  const path = onlyPath(files);
  if (unsupported || expressionsFromFile || expressions.length === 0) {
    return path === undefined ? {} : { path };
  }
  const parsed = parseSedExpressions(expressions);
  if (!parsed) return undefined;
  if (!parsed.sawCommand && parsed.edits.length === 0) return undefined;
  const result: ShellEditSummary = path === undefined ? {} : { path };
  for (const edit of parsed.edits) mergeEditCounts(result, edit);
  return result;
}

interface PerlInvocation {
  inPlace: boolean;
  loop: "none" | "p" | "n";
  checkOnly: boolean;
  programs: (string | undefined)[];
  programSeen: boolean;
  programUnknown: boolean;
  operands: WordToken[];
  invalid: boolean;
}

function parsePerlInvocation(words: WordToken[]): PerlInvocation {
  const invocation: PerlInvocation = {
    inPlace: false,
    loop: "none",
    checkOnly: false,
    programs: [],
    programSeen: false,
    programUnknown: false,
    operands: [],
    invalid: false,
  };
  let endOptions = false;
  let index = 0;
  const consumeProgram = (rawProgram: string | undefined): void => {
    invocation.programSeen = true;
    if (rawProgram === undefined) {
      invocation.programUnknown = true;
      invocation.programs.push(undefined);
      return;
    }
    const literal = shellLiteral(rawProgram);
    if (literal === undefined) {
      invocation.programUnknown = true;
      invocation.programs.push(undefined);
    } else {
      invocation.programs.push(literal);
    }
  };
  while (index < words.length) {
    const word = words[index];
    if (!word) break;
    const raw = word.raw;
    const decoded = shellLiteral(raw);
    if (endOptions) {
      invocation.operands.push(word);
      index++;
      continue;
    }
    if (decoded === "--") { endOptions = true; index++; continue; }
    if (decoded === "-") {
      endOptions = true;
      index++;
      continue;
    }
    const isOption = decoded !== undefined ? decoded.startsWith("-") && decoded.length > 1 : raw.startsWith("-") && raw.length > 1;
    if (!isOption) {
      endOptions = true;
      invocation.operands.push(word);
      index++;
      continue;
    }
    if (decoded === undefined) {
      let cursor = 1;
      let stop = false;
      while (cursor < raw.length && !stop) {
        const ch = raw[cursor] ?? "";
        if (ch === "e" || ch === "E") {
          invocation.programSeen = true;
          const rest = raw.slice(cursor + 1);
          if (rest !== "") {
            consumeProgram(rest);
          } else {
            index++;
            consumeProgram(words[index]?.raw);
          }
          stop = true;
          cursor = raw.length;
          continue;
        }
        if (ch === "i") { invocation.inPlace = true; stop = true; cursor = raw.length; continue; }
        if (ch === "p") { invocation.loop = "p"; cursor++; continue; }
        if (ch === "n") { invocation.loop = "n"; cursor++; continue; }
        if (ch === "c" || ch === "v" || ch === "h" || ch === "d" || ch === "D") { invocation.checkOnly = true; cursor++; continue; }
        if (ch === "0") {
          cursor++;
          while (cursor < raw.length && (raw[cursor] ?? "") >= "0" && (raw[cursor] ?? "") <= "9") cursor++;
          continue;
        }
        if (ch === "I" || ch === "M" || ch === "m") {
          const rest = raw.slice(cursor + 1);
          if (rest === "") index++;
          stop = true;
          cursor = raw.length;
          continue;
        }
        if (ch === "x") { invocation.invalid = true; stop = true; cursor = raw.length; continue; }
        if (ch === "F" || ch === "l" || ch === "C" || ch === "D" || ch === "d") {
          stop = true;
          cursor = raw.length;
          continue;
        }
        cursor++;
      }
      index++;
      continue;
    }
    let cursor = 1;
    while (cursor < decoded.length) {
      const ch = decoded[cursor] ?? "";
      if (ch === "e" || ch === "E") {
        const rest = decoded.slice(cursor + 1);
        if (rest !== "") {
          consumeProgram(rest);
        } else {
          index++;
          if (index >= words.length) { invocation.programSeen = true; invocation.programUnknown = true; invocation.invalid = true; }
          else consumeProgram(words[index]?.raw);
        }
        cursor = decoded.length;
        continue;
      }
      if (ch === "i") { invocation.inPlace = true; cursor = decoded.length; continue; }
      if (ch === "p") { invocation.loop = "p"; cursor++; continue; }
      if (ch === "n") { invocation.loop = "n"; cursor++; continue; }
      if (ch === "c" || ch === "v" || ch === "h" || ch === "d" || ch === "D") { invocation.checkOnly = true; cursor++; continue; }
      if (ch === "0") {
        cursor++;
        if (decoded[cursor] === "x" || decoded[cursor] === "X") {
          cursor++;
          while (cursor < decoded.length && /[0-9a-fA-F]/.test(decoded[cursor] ?? "")) cursor++;
        } else {
          while (cursor < decoded.length && (decoded[cursor] ?? "") >= "0" && (decoded[cursor] ?? "") <= "9") cursor++;
        }
        continue;
      }
      if (ch === "I" || ch === "M" || ch === "m") {
        const rest = decoded.slice(cursor + 1);
        if (rest === "") {
          index++;
          if (index >= words.length) invocation.invalid = true;
        }
        cursor = decoded.length;
        continue;
      }
      if (ch === "x") { invocation.invalid = true; cursor = decoded.length; continue; }
      if (ch === "F" || ch === "l" || ch === "C" || ch === "D" || ch === "d") {
        cursor = decoded.length;
        continue;
      }
      if ("aUsStTwWXuvVh?bf".includes(ch)) { cursor++; continue; }
      invocation.invalid = true;
      cursor = decoded.length;
      continue;
    }
    index++;
  }
  return invocation;
}

function perlSummary(words: WordToken[]): ShellEditSummary | undefined {
  const invocation = parsePerlInvocation(words);
  if (invocation.invalid || invocation.checkOnly) return undefined;
  if (!invocation.programSeen) return undefined;
  if (!invocation.inPlace || invocation.loop === "none" || invocation.operands.length === 0) return undefined;
  const files = invocation.operands.map((word) => shellLiteral(word.raw));
  const path = onlyPath(files);
  if (invocation.loop === "n" || invocation.programUnknown) {
    return path === undefined ? {} : { path };
  }
  const code = invocation.programs.filter((program): program is string => program !== undefined).join("\n");
  const analysis = scanPerlCode(code);
  if (analysis.edits.length === 0) {
    if (!analysis.otherCode) return undefined;
    return path === undefined ? {} : { path };
  }
  const result: ShellEditSummary = path === undefined ? {} : { path };
  for (const edit of analysis.edits) mergeEditCounts(result, edit);
  return result;
}

interface StdoutState {
  target?: ParsedRedirection;
  away: boolean;
}

function normalizeFd(fd: string): string {
  return fd === "" ? "" : fd.replace(/^0+(?=\d)/, "");
}

function stdoutState(redirections: ParsedRedirection[]): StdoutState {
  let target: ParsedRedirection | undefined;
  let away = false;
  for (const redirection of redirections) {
    if (redirectionStdout(redirection)) {
      target = redirection;
      away = true;
      continue;
    }
    if (redirection.op === ">&" && (redirection.fd === "" || redirection.fd === "1")) {
      const literal = redirection.targetRaw === undefined ? undefined : expandShellWord(redirection.targetRaw, true);
      const fd = literal !== undefined && /^\d+$/.test(literal) ? normalizeFd(literal) : undefined;
      if (literal === "-" || fd !== undefined) {
        if (fd === "1") continue;
        target = undefined;
        away = true;
      }
    }
  }
  return { ...(target === undefined ? {} : { target }), away };
}

function isStdoutPassThrough(targetRaw: string | undefined): boolean {
  if (targetRaw === undefined) return false;
  const literal = expandShellWord(targetRaw, true);
  if (literal === undefined) return false;
  return literal === "/dev/stdout" || /^\/(?:dev\/fd|proc\/self\/fd)\/0*1$/.test(literal);
}

interface CommandAnalysis {
  summary?: ShellEditSummary;
  produced?: string;
}

function analyzePatchCommand(args: WordToken[], stdin: StdinSource | undefined): ShellEditSummary | undefined {
  for (const arg of args) {
    const literal = shellLiteral(arg.raw);
    if (literal === "--help" || literal === "-h" || literal === "--version") return undefined;
  }
  if (stdin !== undefined) {
    const program = programFromStdinSource(stdin);
    if (!program) return {};
    if (program.text !== undefined) return patchSummary(program.text);
    if (program.expanded) return {};
    return {};
  }
  const first = args[0];
  if (first !== undefined) {
    const literal = shellLiteral(first.raw);
    if (literal !== undefined) return patchSummary(literal);
  }
  return {};
}

function analyzeCommand(command: ParsedCommand, piped: StdinSource | undefined): CommandAnalysis {
  const explicitStdin = finalStdin(command.redirections);
  const stdin = explicitStdin ?? piped;
  const parts: ShellEditSummary[] = [];

  for (const word of command.words) {
    for (const substitution of word.substitutions) {
      const summary = summarizeShellEdit(substitution);
      if (summary !== undefined) parts.push(summary);
    }
  }
  for (const redirection of command.redirections) {
    if (redirection.targetSubstitutions) {
      for (const substitution of redirection.targetSubstitutions) {
        const summary = summarizeShellEdit(substitution);
        if (summary !== undefined) parts.push(summary);
      }
    }
    if (redirection.heredoc) {
      const resolved = resolveHeredocBody(redirection.heredoc.body, redirection.heredoc.quoted);
      for (const substitution of resolved.substitutions) {
        const summary = summarizeShellEdit(substitution);
        if (summary !== undefined) parts.push(summary);
      }
    }
  }

  if (command.compound !== undefined) {
    return analyzeCompoundCommand(command, command.compound, stdin, parts);
  }

  const words = unwrapWrappers(command.words);
  const executableWord = words[0];
  const executableLiteral = executableWord ? shellLiteral(executableWord.raw) : undefined;
  const executable = executableLiteral?.split("/").at(-1) ?? "";
  const args = words.slice(1);
  const argRaws = args.map((word) => word.raw);

  let direct: ShellEditSummary | undefined;
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(executable)) {
    direct = analyzePython(args, stdin);
  } else if (executable === "node" || executable === "nodejs") {
    direct = analyzeNode(args, stdin);
  } else if (executable === "sed") {
    direct = sedSummary(args);
  } else if (executable === "perl") {
    direct = perlSummary(args);
  } else if (executable === "apply_patch") {
    direct = analyzePatchCommand(args, stdin);
  }
  if (direct !== undefined) parts.push(direct);

  const stdout = stdoutState(command.redirections);
  const stdoutTarget = stdout.target;
  let redirectSummary: ShellEditSummary | undefined;
  if (stdoutTarget !== undefined && stdoutTarget.targetRaw !== undefined && !stdoutTarget.targetProcessSubstitution) {
    const targetPath = expandShellWord(stdoutTarget.targetRaw, true);
    if (targetPath === undefined || !isIgnoredStdoutTarget(targetPath)) {
      redirectSummary = targetPath === undefined ? {} : { path: targetPath };
      const content = writeContent(executable, argRaws, stdin);
      if (content !== undefined) count(redirectSummary, "added", content);
      parts.push(redirectSummary);
    }
  }

  let produced: string | undefined;
  if ((executable === "sed" || executable === "perl") && direct !== undefined) {
    produced = "";
  } else if (stdout.away && !isStdoutPassThrough(stdoutTarget?.targetRaw)) {
    produced = "";
  } else {
    produced = writeContent(executable, argRaws, stdin);
  }

  return {
    ...(parts.length === 0 ? {} : { summary: merge(parts) }),
    ...(produced === undefined ? {} : { produced }),
  };
}

interface PipelineAnalysis {
  summary?: ShellEditSummary;
  produced?: string;
}

function analyzePipeline(commands: ParsedCommand[], input?: StdinSource): PipelineAnalysis {
  const summaries: ShellEditSummary[] = [];
  let piped: StdinSource | undefined = input;
  let produced: string | undefined;
  for (const command of commands) {
    const analysis = analyzeCommand(command, piped);
    if (analysis.summary !== undefined) summaries.push(analysis.summary);
    produced = analysis.produced;
    if (produced !== undefined) {
      piped = { kind: "pipe", content: produced };
    } else {
      piped = { kind: "unknown" };
    }
  }
  const summary = merge(summaries);
  return {
    ...(summary === undefined ? {} : { summary }),
    ...(produced === undefined ? {} : { produced }),
  };
}

function analyzeCompoundCommand(command: ParsedCommand, compound: CompoundCommand, stdin: StdinSource | undefined, parts: ShellEditSummary[]): CommandAnalysis {
  const summaries = [...parts];
  if (compound.headerWords) {
    for (const word of compound.headerWords) {
      for (const substitution of word.substitutions) {
        const summary = summarizeShellEdit(substitution);
        if (summary !== undefined) summaries.push(summary);
      }
    }
  }
  if (compound.headerCommands) {
    for (const pipeline of compound.headerCommands) {
      const analysis = analyzePipeline(pipeline, stdin);
      if (analysis.summary !== undefined) summaries.push(analysis.summary);
    }
  }
  const iterations = compound.iterations;
  let bodySummary: ShellEditSummary | undefined;
  let bodyProduced: string | undefined;
  if (compound.branches !== undefined) {
    const branchSummaries: ShellEditSummary[] = [];
    const branchOutput: (string | undefined)[] = [];
    for (const branch of compound.branches) {
      let produced: string | undefined = "";
      for (const pipeline of branch) {
        const analysis = analyzePipeline(pipeline, stdin);
        if (analysis.summary !== undefined) branchSummaries.push(analysis.summary);
        if (produced !== undefined) {
          if (analysis.produced === undefined) produced = undefined;
          else produced += analysis.produced;
        }
      }
      branchOutput.push(produced);
    }
    bodySummary = merge(branchSummaries);
    const first = branchOutput[0];
    bodyProduced = compound.branches.length === 0 ? ""
      : first !== undefined && branchOutput.every((value) => value === first) ? first : undefined;
  } else if (iterations === 0) {
    bodyProduced = "";
  } else {
    const bodySummaries: ShellEditSummary[] = [];
    let produced: string | undefined = "";
    for (const pipeline of compound.body) {
      const analysis = analyzePipeline(pipeline, stdin);
      if (analysis.summary !== undefined) bodySummaries.push(analysis.summary);
      if (produced !== undefined) {
        if (analysis.produced === undefined) produced = undefined;
        else produced += analysis.produced;
      }
    }
    bodySummary = merge(bodySummaries);
    bodyProduced = produced;
    if (iterations === undefined) {
      if (bodySummary !== undefined) {
        bodySummary = bodySummary.path === undefined ? {} : { path: bodySummary.path };
      }
      bodyProduced = undefined;
    } else if (iterations > 1) {
      if (bodySummary !== undefined) {
        const scaled: ShellEditSummary = bodySummary.path === undefined ? {} : { path: bodySummary.path };
        if (bodySummary.added !== undefined) scaled.added = bodySummary.added * iterations;
        if (bodySummary.removed !== undefined) scaled.removed = bodySummary.removed * iterations;
        bodySummary = scaled;
      }
      if (bodyProduced !== undefined) bodyProduced = bodyProduced.repeat(iterations);
    }
  }
  if (bodySummary !== undefined) summaries.push(bodySummary);

  const stdout = stdoutState(command.redirections);
  const stdoutTarget = stdout.target;
  if (stdoutTarget !== undefined && stdoutTarget.targetRaw !== undefined && !stdoutTarget.targetProcessSubstitution) {
    const targetPath = expandShellWord(stdoutTarget.targetRaw, true);
    if (targetPath === undefined || !isIgnoredStdoutTarget(targetPath)) {
      const redirectSummary: ShellEditSummary = targetPath === undefined ? {} : { path: targetPath };
      if (bodyProduced !== undefined) count(redirectSummary, "added", bodyProduced);
      summaries.push(redirectSummary);
    }
  }
  const produced = stdout.away && !isStdoutPassThrough(stdoutTarget?.targetRaw) ? "" : bodyProduced;
  const summary = merge(summaries);
  return {
    ...(summary === undefined ? {} : { summary }),
    ...(produced === undefined ? {} : { produced }),
  };
}

const LOOP_EXIT_COMMANDS = new Set(["break", "continue", "return", "exit"]);

function hasControlFlowExit(pipelines: ParsedCommand[][]): boolean {
  return pipelines.some((pipeline) => pipeline.some((command) => {
    if (command.compound) {
      if (hasControlFlowExit(command.compound.body)) return true;
      if (command.compound.headerCommands && hasControlFlowExit(command.compound.headerCommands)) return true;
      if (command.compound.branches?.some((branch) => hasControlFlowExit(branch))) return true;
    }
    const words = unwrapWrappers(command.words);
    const literal = shellLiteral(words[0]?.raw);
    return literal !== undefined && LOOP_EXIT_COMMANDS.has(literal.split("/").at(-1) ?? "");
  }));
}

interface ParsedTokenList {
  pipelines: ParsedCommand[][];
  next: number;
}

function parseTokenList(
  tokens: ShellToken[], start: number, end: number,
  stopWord?: string | ReadonlySet<string>, stopControls?: ReadonlySet<string>,
): ParsedTokenList {
  const stopWords = typeof stopWord === "string" ? new Set([stopWord]) : stopWord;
  const pipelines: ParsedCommand[][] = [];
  let pipeline: ParsedCommand[] = [];
  let commandTokens: ShellToken[] = [];

  const flushCommand = (): void => {
    if (commandTokens.length === 0) return;
    const parsed = parseCommandTokens(commandTokens);
    commandTokens = [];
    if (parsed.words.length === 0 && parsed.redirections.length === 0) return;
    pipeline.push(parsed);
  };
  const flushPipeline = (): void => {
    flushCommand();
    if (pipeline.length === 0) return;
    pipelines.push(pipeline);
    pipeline = [];
  };
  const takeRedirects = (from: number): { redirections: ParsedRedirection[]; next: number } => {
    const redirections: ParsedRedirection[] = [];
    let cursor = from;
    while (cursor < end) {
      const token = tokens[cursor];
      if (token?.kind !== "redirect") break;
      redirections.push(parseRedirectionToken(token));
      cursor++;
    }
    return { redirections, next: cursor };
  };
  const findParenClose = (open: number): number => {
    let depth = 0;
    for (let cursor = open; cursor < end; cursor++) {
      const token = tokens[cursor];
      if (token?.kind !== "control") continue;
      if (token.op === "(") depth++;
      else if (token.op === ")") {
        depth--;
        if (depth === 0) return cursor;
      }
    }
    return end;
  };
  const compoundPrefix = new Set(["then", "else", "elif", "do", "if", "while", "until", "!", "time"]);
  const canStartCompound = (): boolean => commandTokens.length === 0 ||
    commandTokens.every((token) => token.kind === "word" && compoundPrefix.has(token.raw));
  const clearCompoundPrefix = (): void => {
    if (commandTokens.length > 0) commandTokens = [];
  };
  const parseIfCompound = (from: number): { compound: CompoundCommand; next: number } | undefined => {
    let cursor = from + 1;
    const conditions: ParsedCommand[][] = [];
    const branches: ParsedCommand[][][] = [];
    const result = (next: number): { compound: CompoundCommand; next: number } => ({
      compound: {
        body: branches.flat(),
        branches,
        ...(conditions.length > 0 ? { headerCommands: conditions } : {}),
      },
      next,
    });
    while (cursor < end) {
      const condition = parseTokenList(tokens, cursor, end, "then");
      if (condition.next >= end) return undefined;
      const thenToken = tokens[condition.next];
      if (thenToken?.kind !== "word" || thenToken.raw !== "then") return undefined;
      conditions.push(...condition.pipelines);
      cursor = condition.next + 1;
      const body = parseTokenList(tokens, cursor, end, new Set(["elif", "else", "fi"]));
      if (body.next >= end) return undefined;
      const keyword = tokens[body.next];
      if (keyword?.kind !== "word") return undefined;
      branches.push(body.pipelines);
      if (keyword.raw === "fi") return result(body.next + 1);
      if (keyword.raw === "else") {
        const elseBody = parseTokenList(tokens, body.next + 1, end, "fi");
        if (elseBody.next >= end) return undefined;
        const fiToken = tokens[elseBody.next];
        if (fiToken?.kind !== "word" || fiToken.raw !== "fi") return undefined;
        branches.push(elseBody.pipelines);
        return result(elseBody.next + 1);
      }
      if (keyword.raw === "elif") {
        cursor = body.next + 1;
        continue;
      }
      return undefined;
    }
    return undefined;
  };
  const caseArmStops = new Set([";;", ";&", ";;&"]);
  const parseCaseCompound = (from: number): { compound: CompoundCommand; next: number } | undefined => {
    let cursor = from + 1;
    const headerWords: WordToken[] = [];
    let foundIn = false;
    while (cursor < end) {
      const subjectToken = tokens[cursor];
      if (subjectToken?.kind === "word" && subjectToken.raw === "in") {
        foundIn = true;
        cursor++;
        break;
      }
      if (subjectToken?.kind === "word") headerWords.push(subjectToken);
      cursor++;
    }
    if (!foundIn) return undefined;
    const branches: ParsedCommand[][][] = [];
    const result = (next: number): { compound: CompoundCommand; next: number } => ({
      compound: {
        body: branches.flat(),
        branches,
        ...(headerWords.length > 0 ? { headerWords } : {}),
      },
      next,
    });
    while (cursor < end) {
      while (cursor < end) {
        const separator = tokens[cursor];
        if (separator?.kind === "newline" || (separator?.kind === "control" && separator.op === ";")) {
          cursor++;
          continue;
        }
        break;
      }
      const token = tokens[cursor];
      if (token?.kind === "word" && token.raw === "esac") return result(cursor + 1);
      if (cursor >= end || !token) return undefined;
      let depth = 0;
      let closedPattern = false;
      while (cursor < end) {
        const pattern = tokens[cursor];
        if (pattern?.kind === "control" && pattern.op === "(") { depth++; cursor++; continue; }
        if (pattern?.kind === "control" && pattern.op === ")") {
          if (depth === 0) { closedPattern = true; cursor++; break; }
          depth--;
          cursor++;
          continue;
        }
        if (pattern?.kind === "word") headerWords.push(pattern);
        cursor++;
      }
      if (!closedPattern) return undefined;
      const arm = parseTokenList(tokens, cursor, end, "esac", caseArmStops);
      branches.push(arm.pipelines);
      cursor = arm.next;
      if (cursor >= end) return undefined;
      const stop = tokens[cursor];
      if (stop?.kind === "control" && caseArmStops.has(stop.op)) {
        cursor++;
        continue;
      }
      if (stop?.kind === "word" && stop.raw === "esac") return result(cursor + 1);
      return undefined;
    }
    return undefined;
  };

  let index = start;
  while (index < end) {
    const token = tokens[index];
    if (!token) break;
    if (stopWords !== undefined && token.kind === "word" && stopWords.has(token.raw) &&
        commandTokens.length === 0 && pipeline.length === 0) {
      return { pipelines, next: index };
    }
    if (stopControls !== undefined && token.kind === "control" && stopControls.has(token.op)) {
      flushPipeline();
      return { pipelines, next: index };
    }
    if (token.kind === "newline") {
      flushPipeline();
      index++;
      continue;
    }
    if (token.kind === "redirect") {
      commandTokens.push(token);
      index++;
      continue;
    }
    if (token.kind === "control") {
      if (token.op === "(" && canStartCompound()) {
        clearCompoundPrefix();
        const close = findParenClose(index);
        const innerEnd = close < end ? close : end;
        const inner = parseTokenList(tokens, index + 1, innerEnd);
        const trailing = takeRedirects(close < end ? close + 1 : end);
        pipeline.push({
          words: [],
          redirections: trailing.redirections,
          compound: { body: inner.pipelines, iterations: 1 },
        });
        index = trailing.next;
        continue;
      }
      if (token.op === "|" || token.op === "|&") {
        flushCommand();
      } else {
        flushPipeline();
      }
      index++;
      continue;
    }
    if (canStartCompound() && token.raw === "{") {
      clearCompoundPrefix();
      const inner = parseTokenList(tokens, index + 1, end, "}");
      let cursor = inner.next;
      if (cursor < end) {
        const closing = tokens[cursor];
        if (closing?.kind === "word" && closing.raw === "}") cursor++;
      }
      const trailing = takeRedirects(cursor);
      pipeline.push({
        words: [],
        redirections: trailing.redirections,
        compound: { body: inner.pipelines, iterations: 1 },
      });
      index = trailing.next;
      continue;
    }
    if (canStartCompound() && token.raw === "if") {
      const parsed = parseIfCompound(index);
      if (parsed) {
        clearCompoundPrefix();
        const trailing = takeRedirects(parsed.next);
        pipeline.push({ words: [], redirections: trailing.redirections, compound: parsed.compound });
        index = trailing.next;
        continue;
      }
    }
    if (canStartCompound() && token.raw === "case") {
      const parsed = parseCaseCompound(index);
      if (parsed) {
        clearCompoundPrefix();
        const trailing = takeRedirects(parsed.next);
        pipeline.push({ words: [], redirections: trailing.redirections, compound: parsed.compound });
        index = trailing.next;
        continue;
      }
    }
    if (canStartCompound() && (token.raw === "for" || token.raw === "while" || token.raw === "until")) {
      clearCompoundPrefix();
      const keyword = token.raw;
      let cursor = index + 1;
      let iterations: number | undefined;
      const headerWords: WordToken[] = [];
      let conditionPipelines: ParsedCommand[][] = [];
      let foundDo = false;
      if (keyword === "for") {
        const varToken = tokens[cursor];
        if (cursor < end && varToken?.kind === "word") {
          cursor++;
          if (!varToken.raw.startsWith("((") && cursor < end) {
            const nextToken = tokens[cursor];
            if (nextToken?.kind === "word" && nextToken.raw === "in") {
              cursor++;
              while (cursor < end) {
                const item = tokens[cursor];
                if (item?.kind !== "word") break;
                headerWords.push(item);
                cursor++;
              }
              if (headerWords.every((word) => shellLiteral(word.raw) !== undefined)) {
                iterations = headerWords.length;
              }
            }
          }
          while (cursor < end) {
            const separator = tokens[cursor];
            if (separator?.kind === "newline" ||
                (separator?.kind === "control" && (separator.op === ";" || separator.op === "&"))) {
              cursor++;
              continue;
            }
            break;
          }
          const doToken = tokens[cursor];
          if (cursor < end && doToken?.kind === "word" && doToken.raw === "do") {
            foundDo = true;
            cursor++;
          }
        }
      } else {
        const condition = parseTokenList(tokens, cursor, end, "do");
        if (condition.next < end) {
          const doToken = tokens[condition.next];
          if (doToken?.kind === "word" && doToken.raw === "do") {
            foundDo = true;
            conditionPipelines = condition.pipelines;
            cursor = condition.next + 1;
          }
        }
      }
      if (!foundDo) {
        commandTokens.push(token);
        index++;
        continue;
      }
      const body = parseTokenList(tokens, cursor, end, "done");
      let afterBody = body.next;
      if (afterBody < end) {
        const doneToken = tokens[afterBody];
        if (doneToken?.kind === "word" && doneToken.raw === "done") afterBody++;
        else afterBody = end;
      }
      if (iterations !== undefined && iterations > 0 && hasControlFlowExit(body.pipelines)) iterations = undefined;
      const trailing = takeRedirects(afterBody);
      const bodyPipelines = keyword === "for" ? body.pipelines : [...conditionPipelines, ...body.pipelines];
      pipeline.push({
        words: [],
        redirections: trailing.redirections,
        compound: {
          body: bodyPipelines,
          ...(iterations === undefined ? {} : { iterations }),
          ...(headerWords.length > 0 ? { headerWords } : {}),
        },
      });
      index = trailing.next;
      continue;
    }
    commandTokens.push(token);
    index++;
  }
  flushPipeline();
  return { pipelines, next: end };
}

function buildPipelines(tokens: ShellToken[]): ParsedCommand[][] {
  return parseTokenList(tokens, 0, tokens.length).pipelines;
}

function commandStdoutText(command: string): string | undefined {
  const pipelines = buildPipelines(tokenizeShell(command));
  let out = "";
  for (const pipeline of pipelines) {
    const produced = analyzePipeline(pipeline).produced;
    if (produced === undefined) return undefined;
    out += produced;
  }
  return pipelines.length > 0 ? out : undefined;
}

function commandSubOutput(command: string): string | undefined {
  const text = commandStdoutText(command);
  return text === undefined ? undefined : text.replace(/\n+$/, "");
}

function processSubstitutionOutput(raw: string | undefined): string | undefined {
  if (raw === undefined || !raw.startsWith("<(") || !raw.endsWith(")")) return undefined;
  return commandStdoutText(raw.slice(2, -1));
}

const hasGlobMeta = (text: string): boolean => text.includes("*") || text.includes("?") || text.includes("[");

function expandShellWord(raw: string, pathMode = false, wordSplit = false): string | undefined {
  if (!/[$`]|<\(|>\(/.test(raw)) {
    const literal = shellLiteral(raw);
    return pathMode && literal === "" ? undefined : literal;
  }
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return undefined;
      out += raw.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      let cursor = i + 2;
      let body = "";
      let closed = false;
      while (cursor < raw.length) {
        const current = raw[cursor] ?? "";
        if (current === "\\") {
          const escaped = raw[cursor + 1];
          if (escaped === undefined) return undefined;
          body += `\\${escaped}`;
          cursor += 2;
          continue;
        }
        if (current === "'") { closed = true; cursor++; break; }
        body += current;
        cursor++;
      }
      if (!closed) return undefined;
      const decoded = decodeShellAnsiC(body);
      if (decoded === undefined) return undefined;
      out += decoded;
      i = cursor;
      continue;
    }
    if (ch === "$" && raw[i + 1] === '"') { i++; continue; }
    if (ch === '"') {
      let cursor = i + 1;
      let closed = false;
      while (cursor < raw.length) {
        const current = raw[cursor] ?? "";
        if (current === "\\") {
          const escaped = raw[cursor + 1];
          if (escaped === undefined) return undefined;
          if (escaped === "\n") { cursor += 2; continue; }
          if (escaped === "\r" && raw[cursor + 2] === "\n") { cursor += 3; continue; }
          if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") out += escaped;
          else out += `\\${escaped}`;
          cursor += 2;
          continue;
        }
        if (current === '"') { cursor++; closed = true; break; }
        if (current === "$" && raw[cursor + 1] === "(") {
          if (raw[cursor + 2] === "(") {
            if (pathMode) return undefined;
            out += "0";
            cursor = scanBalancedParens(raw, cursor + 1);
            continue;
          }
          const sub = scanCommandSub(raw, cursor);
          const text = commandSubOutput(sub.inner);
          if (text === undefined) return undefined;
          out += text;
          cursor = sub.next;
          continue;
        }
        if (current === "$" && raw[cursor + 1] === "{") return undefined;
        if (current === "$" && raw[cursor + 1] !== undefined && /[A-Za-z_(@*#?$!0-9-]/.test(raw[cursor + 1] ?? "")) return undefined;
        if (current === "`") {
          const sub = scanBacktick(raw, cursor);
          const text = commandSubOutput(sub.inner);
          if (text === undefined) return undefined;
          out += text;
          cursor = sub.next;
          continue;
        }
        out += current;
        cursor++;
      }
      if (!closed) return undefined;
      i = cursor;
      continue;
    }
    if (ch === "\\") {
      const escaped = raw[i + 1];
      if (escaped === undefined) return undefined;
      if (escaped === "\n") { i += 2; continue; }
      if (escaped === "\r" && raw[i + 2] === "\n") { i += 3; continue; }
      out += escaped;
      i += 2;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "(") {
      if (raw[i + 2] === "(") {
        if (pathMode) return undefined;
        out += "0";
        i = scanBalancedParens(raw, i + 1);
        continue;
      }
      const sub = scanCommandSub(raw, i);
      const text = commandSubOutput(sub.inner);
      if (text === undefined) return undefined;
      if (pathMode) {
        if (/[\s*?[\]]/.test(text)) return undefined;
        out += text;
      } else if (wordSplit) {
        if (hasGlobMeta(text)) return undefined;
        out += text.replace(/\n/g, " ");
      } else {
        out += text;
      }
      i = sub.next;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "{") return undefined;
    if (ch === "$" && raw[i + 1] !== undefined && /[A-Za-z_(@*#?$!0-9-]/.test(raw[i + 1] ?? "")) return undefined;
    if (ch === "`") {
      const sub = scanBacktick(raw, i);
      const text = commandSubOutput(sub.inner);
      if (text === undefined) return undefined;
      if (pathMode) {
        if (/[\s*?[\]]/.test(text)) return undefined;
        out += text;
      } else if (wordSplit) {
        if (hasGlobMeta(text)) return undefined;
        out += text.replace(/\n/g, " ");
      } else {
        out += text;
      }
      i = sub.next;
      continue;
    }
    if ((ch === "<" || ch === ">") && raw[i + 1] === "(") {
      const close = scanCommandGroupEnd(raw, i + 2);
      if (close >= raw.length) return undefined;
      out += "/dev/fd/0";
      i = close + 1;
      continue;
    }
    if (ch === "~" && i === 0) return undefined;
    if (pathMode && "*?[{".includes(ch)) return undefined;
    out += ch;
    i++;
  }
  if (pathMode && out === "") return undefined;
  return out;
}

function expandShellWordFields(raw: string): string[] | undefined {
  const pieces: { text: string; split: boolean }[] = [];
  let literal = "";
  let literalStart = 0;
  const appendLiteral = (text: string, start: number): void => {
    if (literal === "") literalStart = start;
    literal += text;
  };
  const flushLiteral = (): boolean => {
    if (literal === "") return true;
    const input = literalStart > 0 && literal.startsWith("~") ? `\\${literal}` : literal;
    const expanded = expandShellWord(input, false, false);
    if (expanded === undefined) return false;
    pieces.push({ text: expanded, split: false });
    literal = "";
    return true;
  };
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (ch === "'") {
      const end = raw.indexOf("'", i + 1);
      const stop = end < 0 ? raw.length : end + 1;
      appendLiteral(raw.slice(i, stop), i);
      i = stop;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      let cursor = i + 2;
      let closed = false;
      while (cursor < raw.length) {
        if (raw[cursor] === "\\") { cursor += 2; continue; }
        if (raw[cursor] === "'") { closed = true; cursor++; break; }
        cursor++;
      }
      const stop = closed ? cursor : raw.length;
      appendLiteral(raw.slice(i, stop), i);
      i = stop;
      continue;
    }
    if (ch === '"' || (ch === "$" && raw[i + 1] === '"')) {
      let cursor = ch === "$" ? i + 2 : i + 1;
      let closed = false;
      while (cursor < raw.length) {
        const inner = raw[cursor] ?? "";
        if (inner === "\\") { cursor += 2; continue; }
        if (inner === '"') { closed = true; cursor++; break; }
        if (inner === "$" && raw[cursor + 1] === "(") {
          if (raw[cursor + 2] === "(") cursor = scanBalancedParens(raw, cursor + 1);
          else cursor = scanCommandSub(raw, cursor).next;
          continue;
        }
        if (inner === "`") { cursor = scanBacktick(raw, cursor).next; continue; }
        cursor++;
      }
      const stop = closed ? cursor : raw.length;
      appendLiteral(raw.slice(i, stop), i);
      i = stop;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= raw.length) { appendLiteral("\\", i); i++; continue; }
      if (raw[i + 1] === "\r" && raw[i + 2] === "\n") { appendLiteral(raw.slice(i, i + 3), i); i += 3; continue; }
      appendLiteral(raw.slice(i, i + 2), i);
      i += 2;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] === "(") {
      const stop = scanBalancedParens(raw, i + 1);
      appendLiteral(raw.slice(i, stop), i);
      i = stop;
      continue;
    }
    if ((ch === "<" || ch === ">") && raw[i + 1] === "(") {
      const close = scanCommandGroupEnd(raw, i + 2);
      const stop = close < raw.length ? close + 1 : raw.length;
      appendLiteral(raw.slice(i, stop), i);
      i = stop;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "(") {
      if (!flushLiteral()) return undefined;
      const sub = scanCommandSub(raw, i);
      const text = commandSubOutput(sub.inner);
      if (text === undefined || hasGlobMeta(text)) return undefined;
      pieces.push({ text, split: true });
      i = sub.next;
      continue;
    }
    if (ch === "`") {
      if (!flushLiteral()) return undefined;
      const sub = scanBacktick(raw, i);
      const text = commandSubOutput(sub.inner);
      if (text === undefined || hasGlobMeta(text)) return undefined;
      pieces.push({ text, split: true });
      i = sub.next;
      continue;
    }
    appendLiteral(ch, i);
    i++;
  }
  if (!flushLiteral()) return undefined;
  const fields: string[] = [];
  let current = "";
  let started = false;
  for (const piece of pieces) {
    if (!piece.split) {
      current += piece.text;
      started = true;
      continue;
    }
    for (const ch of piece.text) {
      if (ch === " " || ch === "\t" || ch === "\n") {
        if (started) {
          fields.push(current);
          current = "";
          started = false;
        }
      } else {
        current += ch;
        started = true;
      }
    }
  }
  if (started) fields.push(current);
  return fields;
}

export function summarizeShellEdit(command: string): ShellEditSummary | undefined {
  const summaries: ShellEditSummary[] = [];
  for (const pipeline of buildPipelines(tokenizeShell(command))) {
    const analysis = analyzePipeline(pipeline);
    if (analysis.summary !== undefined) summaries.push(analysis.summary);
  }
  return merge(summaries);
}
