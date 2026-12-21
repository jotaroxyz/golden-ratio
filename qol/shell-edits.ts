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

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "\n": "", "\r\n": "" };
const unescape = (text: string) => text.replace(/\\(\r\n|[\s\S])/g, (_match, escaped: string) => ESCAPES[escaped] ?? escaped);


type ShellToken =
  | { kind: "word"; raw: string }
  | { kind: "op"; op: string; heredoc?: { marker?: string; body?: string } }
  | { kind: "newline" };

const SHELL_LITERAL_SPECIAL = /['"\\$`*?()[\]{}~]/g;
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
        if (escaped === "\n") {
          index = special + 2;
          spanStart = index;
          continue;
        }
        if (escaped === "\r" && word[special + 2] === "\n") {
          index = special + 3;
          spanStart = index;
          continue;
        }
        if (escaped === "$" || escaped === "`" || escaped === '"' || escaped === "\\") {
          chunks.push(escaped);
        } else {
          chunks.push(`\\${escaped}`);
        }
        index = special + 2;
        spanStart = index;
      }
      if (!closed) return undefined;
      continue;
    }
    if (char === "\\") {
      const escaped = word[index + 1];
      if (escaped === undefined) return undefined;
      if (escaped === "\n") {
        index += 2;
        continue;
      }
      if (escaped === "\r" && word[index + 2] === "\n") {
        index += 3;
        continue;
      }
      chunks.push(escaped);
      index += 2;
      continue;
    }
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

function skipCommandSub(command: string, index: number): number {
  let depth = 0;
  let cursor = index;
  while (cursor < command.length) {
    const char = command[cursor] ?? "";
    if (char === "'") {
      cursor++;
      while (cursor < command.length && command[cursor] !== "'") cursor++;
      cursor++;
      continue;
    }
    if (char === '"') {
      cursor++;
      while (cursor < command.length) {
        if (command[cursor] === "\\") cursor += 2;
        else if (command[cursor] === '"') { cursor++; break; }
        else cursor++;
      }
      continue;
    }
    if (char === "\\") { cursor += 2; continue; }
    if (char === "(") depth++;
    if (char === ")") {
      depth--;
      if (depth <= 0) return cursor + 1;
    }
    cursor++;
  }
  return command.length;
}

const SHELL_WORD_SPECIAL = /[\s|&;<>()'"\\$`]/g;
const SHELL_DOUBLE_SPECIAL = /["\\$`]/g;
const SHELL_ANSI_SPECIAL = /['\\]/g;
const SHELL_BACKTICK_SPECIAL = /[\\`]/g;

function skipBacktick(command: string, index: number): number {
  let cursor = index + 1;
  while (cursor < command.length) {
    SHELL_BACKTICK_SPECIAL.lastIndex = cursor;
    const match = SHELL_BACKTICK_SPECIAL.exec(command);
    if (!match) return command.length;
    if (match[0] === "\\") cursor = match.index + 2;
    else return match.index + 1;
  }
  return command.length;
}

function isWordBoundary(char: string | undefined): boolean {
  if (char === undefined) return true;
  const code = char.charCodeAt(0);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) {
    return code === 124 || code === 38 || code === 59 || code === 60 || code === 62 || code === 40 || code === 41;
  }
  return /\s/.test(char);
}

function redirectOpAt(command: string, index: number): { op: string; length: number } | undefined {
  const rest = command.slice(index);
  const match = /^(<<<|<<-|<<|>>|>\||<>|>&|<&|<|>)/.exec(rest);
  if (!match) return undefined;
  return { op: match[1] ?? "", length: match[1]?.length ?? 0 };
}

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const pendingHeredocs: { token: Extract<ShellToken, { kind: "op" }>; markerRaw?: string; stripTabs: boolean }[] = [];
  let waitingMarker: (typeof pendingHeredocs)[number] | undefined;
  let index = 0;

  const consumeHeredocs = () => {
    for (const descriptor of pendingHeredocs) {
      const marker = shellLiteral(descriptor.markerRaw);
      if (marker === undefined) {
        descriptor.token.heredoc = { marker: descriptor.markerRaw, body: undefined };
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
        if (line === marker) {
          let body = command.slice(lineStart, cursor);
          if (descriptor.stripTabs) body = body.replace(/^\t+/gm, "");
          descriptor.token.heredoc = { marker: descriptor.markerRaw, body };
          index = newline < 0 ? command.length : newline + 1;
          found = true;
          break;
        }
        if (newline < 0) break;
        cursor = newline + 1;
      }
      if (!found) {
        descriptor.token.heredoc = { marker: descriptor.markerRaw, body: undefined };
        index = command.length;
      }
    }
    pendingHeredocs.length = 0;
  };

  while (index < command.length) {
    const char = command[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") {
      index++;
      continue;
    }
    if (char === "\n") {
      tokens.push({ kind: "newline" });
      waitingMarker = undefined;
      index++;
      consumeHeredocs();
      continue;
    }
    if (char === "#") {
      while (index < command.length && command[index] !== "\n") index++;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "op", op: char });
      waitingMarker = undefined;
      index++;
      continue;
    }
    if (char === "&") {
      const op = command.startsWith("&>>", index) ? "&>>" : command.startsWith("&>", index) ? "&>" : command.startsWith("&&", index) ? "&&" : "&";
      tokens.push({ kind: "op", op });
      waitingMarker = undefined;
      index += op.length;
      continue;
    }
    if (char === "|") {
      const op = command.startsWith("||", index) ? "||" : command.startsWith("|&", index) ? "|&" : "|";
      tokens.push({ kind: "op", op });
      waitingMarker = undefined;
      index += op.length;
      continue;
    }
    if (char === ";") {
      const op = command.startsWith(";;", index) ? ";;" : ";";
      tokens.push({ kind: "op", op });
      waitingMarker = undefined;
      index += op.length;
      continue;
    }
    if (char === "<" || char === ">") {
      const redirect = redirectOpAt(command, index);
      if (redirect) {
        const token: Extract<ShellToken, { kind: "op" }> = { kind: "op", op: redirect.op };
        tokens.push(token);
        if (redirect.op === "<<" || redirect.op === "<<-") {
          const descriptor = { token, stripTabs: redirect.op === "<<-" };
          pendingHeredocs.push(descriptor);
          waitingMarker = descriptor;
        } else {
          waitingMarker = undefined;
        }
        index += redirect.length;
        continue;
      }
    }
    if (char >= "0" && char <= "9") {
      let digitsEnd = index;
      while (digitsEnd < command.length) {
        const digit = command.charCodeAt(digitsEnd);
        if (digit < 48 || digit > 57) break;
        digitsEnd++;
      }
      const redirect = redirectOpAt(command, digitsEnd);
      if (redirect) {
        const op = `${command.slice(index, digitsEnd)}${redirect.op}`;
        tokens.push({ kind: "op", op });
        waitingMarker = undefined;
        index = digitsEnd + redirect.length;
        continue;
      }
    }
    let cursor = index;
    while (cursor < command.length) {
      SHELL_WORD_SPECIAL.lastIndex = cursor;
      const match = SHELL_WORD_SPECIAL.exec(command);
      if (!match) {
        cursor = command.length;
        break;
      }
      cursor = match.index;
      const current = command[cursor] ?? "";
      if (isWordBoundary(current)) break;
      if (current === "'") {
        const end = command.indexOf("'", cursor + 1);
        cursor = end < 0 ? command.length : end + 1;
        continue;
      }
      if (current === '"') {
        cursor++;
        while (cursor < command.length) {
          SHELL_DOUBLE_SPECIAL.lastIndex = cursor;
          const innerMatch = SHELL_DOUBLE_SPECIAL.exec(command);
          if (!innerMatch) {
            cursor = command.length;
            break;
          }
          cursor = innerMatch.index;
          const inner = innerMatch[0];
          if (inner === "\\") cursor += 2;
          else if (inner === '"') { cursor++; break; }
          else if (inner === "$" && command[cursor + 1] === "(") cursor = skipCommandSub(command, cursor + 1);
          else if (inner === "`") cursor = skipBacktick(command, cursor);
          else cursor++;
        }
        continue;
      }
      if (current === "\\") {
        cursor += 2;
        continue;
      }
      if (current === "$" && command[cursor + 1] === "(") {
        cursor = skipCommandSub(command, cursor + 1);
        continue;
      }
      if (current === "$" && command[cursor + 1] === "'") {
        cursor += 2;
        while (cursor < command.length) {
          SHELL_ANSI_SPECIAL.lastIndex = cursor;
          const ansiMatch = SHELL_ANSI_SPECIAL.exec(command);
          if (!ansiMatch) {
            cursor = command.length;
            break;
          }
          if (ansiMatch[0] === "\\") {
            cursor = ansiMatch.index + 2;
            continue;
          }
          cursor = ansiMatch.index + 1;
          break;
        }
        continue;
      }
      if (current === "`") {
        cursor = skipBacktick(command, cursor);
        continue;
      }
      cursor++;
    }
    if (cursor === index) {
      index++;
      continue;
    }
    const raw = command.slice(index, cursor);
    tokens.push({ kind: "word", raw });
    if (waitingMarker) {
      waitingMarker.markerRaw = raw;
      waitingMarker = undefined;
    }
    index = cursor;
  }
  if (pendingHeredocs.length > 0) consumeHeredocs();
  return tokens;
}

interface ParsedCommand {
  words: string[];
  stdout: boolean;
  stdoutTarget?: string;
  heredoc?: { marker?: string; body?: string };
}

function parseRedirectOperator(op: string): { fd: string; kind: string } {
  const match = /^(\d*)(.*)$/.exec(op);
  return { fd: match?.[1] ?? "", kind: match?.[2] ?? op };
}

function parseCommandTokens(tokens: ShellToken[]): ParsedCommand {
  const parsed: ParsedCommand = { words: [], stdout: false };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token || token.kind === "newline") continue;
    if (token.kind === "word") {
      parsed.words.push(token.raw);
      continue;
    }
    const { fd, kind } = parseRedirectOperator(token.op);
    if (kind === "<<" || kind === "<<-") {
      const next = tokens[index + 1];
      let marker: string | undefined;
      if (next?.kind === "word") {
        marker = next.raw;
        index++;
      }
      parsed.heredoc = { ...(token.heredoc ?? {}), ...(marker === undefined ? {} : { marker }) };
      continue;
    }
    if (kind === "<<<") {
      if (tokens[index + 1]?.kind === "word") index++;
      continue;
    }
    if (kind === "<" || kind === "<>" || kind === "<&" || kind === ">&" || kind === "&>" || kind === "&>>" ||
        kind === ">" || kind === ">>" || kind === ">|") {
      const next = tokens[index + 1];
      const target = next?.kind === "word" ? next.raw : undefined;
      if (next?.kind === "word") index++;
      let writesStdout = false;
      if (kind === ">" || kind === ">>" || kind === ">|") writesStdout = fd === "" || fd === "1";
      else if (kind === "&>" || kind === "&>>") writesStdout = true;
      else if (kind === ">&") {
        const targetLiteral = shellLiteral(target);
        const fdTarget = targetLiteral === "-" || (targetLiteral !== undefined && /^\d+$/.test(targetLiteral));
        if (!fdTarget && (fd === "" || fd === "1")) writesStdout = true;
      }
      if (writesStdout) {
        parsed.stdout = true;
        parsed.stdoutTarget = target;
      }
      continue;
    }
  }
  return parsed;
}

function writeContent(executable: string, args: string[], body: string | undefined, marker: string | undefined): string | undefined {
  if (executable === "cat" && body !== undefined) {
    return /[\\'"]/.test(marker ?? "") || !/[$`\\]/.test(body) ? body : undefined;
  }
  if (executable !== "echo" && executable !== "printf") return undefined;
  const literals = args.map(shellLiteral);
  if (literals.includes(undefined)) return undefined;
  if (executable === "printf") {
    const [format = "", ...values] = literals;
    return !format.includes("%")
      ? unescape(format)
      : !/^%[sb](?:\\n)?$/.test(format)
        ? undefined
        : values
            .map((text) => (format.startsWith("%b") ? unescape(text!) : text) + (format.endsWith("\\n") ? "\n" : ""))
            .join("");
  }
  const noNewline = literals[0] === "-n";
  if (noNewline) literals.shift();
  return literals[0]?.startsWith("-") ? undefined : literals.join(" ") + (noNewline ? "" : "\n");
}


interface ScriptToken {
  kind: "id" | "string" | "number" | "punct" | "regex" | "newline";
  value: string;
  literal?: string;
}

const NEWLINE_TOKEN: ScriptToken = { kind: "newline", value: "\n" };

interface ScriptValue {
  kind: "text" | "path" | "handle" | "other" | "ref";
  text?: string;
  refName?: string;
  delta?: EditCount;
}

const JS_REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await", "new", "else", "do",
]);
const SCRIPT_NUMBER = /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)/y;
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
const ASSIGNMENT_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%="]);
const ARG_STOP = new Set([",", ")"]);
const PAREN_STOP = new Set([")"]);
const WITH_STOP = new Set(["as", ",", ":", "\n", ";"]);
const STATEMENT_STOP = new Set(["\n", ";", ":", ",", ")", "]", "}"]);
const ASSIGNMENT_STOP = new Set(["\n", ";"]);

function isIdentifierStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentifierPartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 36;
}

function lexPython(source: string): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") { index++; continue; }
    if (char === "\n") { tokens.push(NEWLINE_TOKEN); index++; continue; }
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
      const advance: number = opening.length;
      index += advance;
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
      const literal = lower.includes("f") ? undefined : lower.includes("r") ? body : unescape(body);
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
    index++;
  }
  return tokens;
}

function skipTemplateExpression(source: string, index: number): number {
  let depth = 0;
  let cursor = index;
  while (cursor < source.length) {
    const char = source[cursor] ?? "";
    if (char === "'" || char === '"') {
      const quote = char;
      cursor++;
      while (cursor < source.length) {
        if (source[cursor] === "\\") cursor += 2;
        else if (source[cursor] === quote) { cursor++; break; }
        else cursor++;
      }
      continue;
    }
    if (char === "`") { cursor = skipTemplateExpression(source, cursor + 1); continue; }
    if (char === "{") depth++;
    if (char === "}") {
      depth--;
      if (depth <= 0) return cursor + 1;
    }
    cursor++;
  }
  return source.length;
}

function lexJavaScript(source: string): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  let index = 0;
  const canStartRegex = (): boolean => {
    const last = tokens.at(-1);
    if (!last) return true;
    if (last.kind === "newline") return true;
    if (last.kind === "id") return JS_REGEX_KEYWORDS.has(last.value);
    if (last.kind === "punct") return last.value !== ")" && last.value !== "]" && last.value !== "}" && last.value !== "++" && last.value !== "--";
    return false;
  };
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === " " || char === "\t" || char === "\r") { index++; continue; }
    if (char === "\n") { tokens.push(NEWLINE_TOKEN); index++; continue; }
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
      const quote = char;
      index++;
      const bodyStart = index;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "\\") { index += 2; continue; }
        if (source[index] === quote) { closed = true; break; }
        if (source[index] === "\n") break;
        index++;
      }
      const body = source.slice(bodyStart, index);
      if (closed) index++;
      tokens.push({ kind: "string", value: body, literal: closed ? unescape(body) : undefined });
      continue;
    }
    if (char === "`") {
      index++;
      const bodyStart = index;
      let interpolated = false;
      let closed = false;
      let closeIndex = source.length;
      while (index < source.length) {
        if (source[index] === "\\") { index += 2; continue; }
        if (source[index] === "`") { closed = true; closeIndex = index; index++; break; }
        if (source[index] === "$" && source[index + 1] === "{") {
          interpolated = true;
          index = skipTemplateExpression(source, index + 2);
          continue;
        }
        index++;
      }
      const body = source.slice(bodyStart, closeIndex);
      tokens.push({ kind: "string", value: body, literal: closed && !interpolated ? unescape(body) : undefined });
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
        cursor++;
        while (cursor < source.length) {
          const code = source.charCodeAt(cursor);
          if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) cursor++;
          else break;
        }
        tokens.push({ kind: "regex", value: source.slice(index, cursor) });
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

  private pathOf(value: ScriptValue | undefined): string | undefined {
    if (!value) return undefined;
    if (value.kind === "text" || value.kind === "path" || value.kind === "handle") return value.text;
    return undefined;
  }

  private recordTarget(path: string | undefined): void {
    this.targets.add(path);
  }

  private recordWrite(path: string | undefined, content: ScriptValue | undefined): void {
    this.targets.add(path);
    if (!content || content.kind !== "text") return;
    if (content.delta) {
      if (content.delta.added !== undefined) this.result.added = (this.result.added ?? 0) + content.delta.added;
      if (content.delta.removed !== undefined) this.result.removed = (this.result.removed ?? 0) + content.delta.removed;
    }
    if (content.text !== undefined) count(this.result, "added", content.text);
  }

  private replaceValue(receiver: ScriptValue, args: ScriptValue[]): ScriptValue {
    const oldValue = args[0];
    const newValue = args[1];
    const removed = oldValue?.kind === "text" && oldValue.text !== undefined ? lineCount(oldValue.text) : undefined;
    const added = newValue?.kind === "text" && newValue.text !== undefined ? lineCount(newValue.text) : undefined;
    const replacement: EditCount = {
      ...(added === undefined ? {} : { added }),
      ...(removed === undefined ? {} : { removed }),
    };
    const delta = mergeCounts(receiver.delta, replacement);
    return { kind: "text", ...(delta ? { delta } : {}) };
  }

  private applyNamedCall(name: string, args: ScriptValue[]): ScriptValue {
    const base = name.split(".").at(-1) ?? name;
    if (base === "Path" && (name === "Path" || name.endsWith(".Path"))) {
      return { kind: "path", text: this.pathOf(args[0]) };
    }
    if (name === "open" && this.python) {
      const path = this.pathOf(args[0]);
      const mode = args[1]?.kind === "text" ? args[1].text : undefined;
      const writable = mode !== undefined && /^[wax]/.test(mode.trim());
      if (writable) this.recordTarget(path);
      return { kind: "handle", ...(path === undefined ? {} : { text: path }) };
    }
    if (base === "writeFileSync" || base === "writeFile" || base === "appendFileSync" || base === "appendFile") {
      this.recordWrite(this.pathOf(args[0]), args[1]);
      return { kind: "other" };
    }
    if (base === "readFileSync" || base === "readFile" || base === "read_text" || base === "read_bytes") {
      return { kind: "text" };
    }
    return { kind: "other" };
  }

  private applyMember(receiver: ScriptValue, property: string, args: ScriptValue[]): ScriptValue {
    if (property === "replace" || property === "replaceAll") {
      if (receiver.kind === "path") return { kind: "other" };
      return this.replaceValue(receiver, args);
    }
    if (property === "write_text" || property === "write_bytes") {
      const path = receiver.kind === "path" || receiver.kind === "handle" ? receiver.text : undefined;
      this.recordWrite(path, args[0]);
      return { kind: "other" };
    }
    if (property === "read_text" || property === "read_bytes" || property === "read") {
      return { kind: "text" };
    }
    if (property === "write" && receiver.kind === "handle") {
      this.recordWrite(receiver.text, args[0]);
      return { kind: "other" };
    }
    if (receiver.kind === "ref" && receiver.refName !== undefined) {
      return this.applyNamedCall(`${receiver.refName}.${property}`, args);
    }
    return this.applyNamedCall(property, args);
  }

  private applyCall(value: ScriptValue, args: ScriptValue[]): ScriptValue {
    if (value.kind === "ref" && value.refName !== undefined) return this.applyNamedCall(value.refName, args);
    return { kind: "other" };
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

  private parseArgs(): ScriptValue[] {
    const args: ScriptValue[] = [];
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "newline") { this.pos++; continue; }
      if (token.kind === "punct" && token.value === ")") { this.pos++; break; }
      if (token.kind === "punct" && token.value === ",") { this.pos++; continue; }
      if (token.kind === "id" && this.peek(1)?.kind === "punct" && this.peek(1)?.value === "=") {
        this.pos += 2;
        args.push(this.parseExpression(ARG_STOP));
      } else {
        args.push(this.parseExpression(ARG_STOP));
      }
      const next = this.peek();
      if (next?.kind === "punct" && next.value === ",") { this.pos++; continue; }
      if (next?.kind === "punct" && next.value === ")") { this.pos++; break; }
      if (next?.kind === "newline") { this.pos++; continue; }
      if (this.pos < this.tokens.length && next && !(next.kind === "punct" && next.value === ")")) this.pos++;
    }
    return args;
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
      this.pos++;
      return { kind: "text", ...(token.literal === undefined ? {} : { text: token.literal }) };
    }
    if (token.kind === "regex" || token.kind === "number") {
      this.pos++;
      return { kind: "text" };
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
      const value = this.parseExpression(PAREN_STOP);
      if (this.peek()?.kind === "punct" && this.peek()?.value === ")") this.pos++;
      return value;
    }
    if (token.value === "[") {
      this.skipBalanced("[", "]");
      return { kind: "other" };
    }
    if (token.value === "{") return { kind: "other" };
    return { kind: "other" };
  }

  private parseExpression(stops: Set<string>): ScriptValue {
    let value = this.parsePrimary();
    while (this.pos < this.tokens.length) {
      const token = this.tokens[this.pos];
      if (!token) break;
      if (stops.has(token.value)) break;
      if (token.kind === "newline" && stops.has("\n")) break;
      if (token.kind === "punct" && token.value === ".") {
        const propertyToken = this.peek(1);
        if (propertyToken?.kind === "id") {
          const property = propertyToken.value;
          this.pos += 2;
          if (this.peek()?.kind === "punct" && this.peek()?.value === "(") {
            this.pos++;
            const args = this.parseArgs();
            value = this.applyMember(value, property, args);
          } else {
            value = value.kind === "ref" && value.refName !== undefined
              ? { kind: "ref", refName: `${value.refName}.${property}` }
              : { kind: "other" };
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
        value = { kind: "other" };
        continue;
      }
      if (token.kind === "punct" && (token.value === "++" || token.value === "--")) {
        this.pos++;
        continue;
      }
      if ((token.kind === "punct" && BINARY_OPERATORS.has(token.value)) ||
          (token.kind === "id" && WORD_OPERATORS.has(token.value))) {
        const op = token.value;
        this.pos++;
        if (stops.has(op)) break;
        const right = this.parseExpression(stops);
        if (op === "+" && value.kind === "text" && right.kind === "text" && value.text !== undefined && right.text !== undefined) {
          value = { kind: "text", text: value.text + right.text, ...(mergeCounts(value.delta, right.delta) ? { delta: mergeCounts(value.delta, right.delta) } : {}) };
        } else {
          const delta = mergeCounts(value.delta, right.delta);
          value = { kind: "other", ...(delta ? { delta } : {}) };
        }
        continue;
      }
      break;
    }
    return value;
  }

  private parseWith(): void {
    this.pos++;
    while (this.pos < this.tokens.length) {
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
      break;
    }
    if (this.peek()?.kind === "punct" && this.peek()?.value === ":") this.pos++;
  }

  run(): ShellEditSummary | undefined {
    while (this.pos < this.tokens.length) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === "newline") { this.pos++; continue; }
      if (token.kind === "punct" && (token.value === ";" || token.value === "{" || token.value === "}")) {
        this.pos++;
        continue;
      }
      if (this.python && token.kind === "id" && token.value === "with") {
        this.parseWith();
        continue;
      }
      if (!this.python && token.kind === "id" && (token.value === "const" || token.value === "let" || token.value === "var")) {
        this.pos++;
        this.parseAssignment();
        continue;
      }
      if (token.kind === "id" && this.isAssignmentAt(this.pos)) {
        this.parseAssignment();
        continue;
      }
      const before = this.pos;
      this.parseExpression(STATEMENT_STOP);
      if (this.pos === before) this.pos++;
    }
    if (this.targets.size === 0) return undefined;
    const path = onlyPath(this.targets);
    return path === undefined ? { ...this.result } : { ...this.result, path };
  }

  private isAssignmentAt(index: number): boolean {
    const next = this.tokens[index + 1];
    return next?.kind === "punct" && ASSIGNMENT_OPERATORS.has(next.value);
  }

  private parseAssignment(): void {
    const nameToken = this.peek();
    if (!nameToken || nameToken.kind !== "id") return;
    const opToken = this.peek(1);
    if (!opToken || opToken.kind !== "punct" || !ASSIGNMENT_OPERATORS.has(opToken.value)) return;
    const name = nameToken.value;
    const op = opToken.value;
    this.pos += 2;
    const value = this.parseExpression(ASSIGNMENT_STOP);
    if (op === "=") {
      this.bindings.set(name, value);
      return;
    }
    const previous = this.bindings.get(name);
    if (op === "+=" && previous?.kind === "text" && previous.text !== undefined && value.kind === "text" && value.text !== undefined) {
      const delta = mergeCounts(previous.delta, value.delta);
      this.bindings.set(name, { kind: "text", text: previous.text + value.text, ...(delta ? { delta } : {}) });
      return;
    }
    const delta = mergeCounts(previous?.delta, value.delta);
    this.bindings.set(name, { kind: "text", ...(delta ? { delta } : {}) });
  }
}

function hasWriteApi(source: string): boolean {
  return source.includes("open") || source.includes("write") || source.includes("append");
}

function scriptSummary(source: string, python: boolean): ShellEditSummary | undefined {
  if (!hasWriteApi(source)) return undefined;
  return new ScriptAnalyzer(source, python).run();
}


function parseSubstitutions(expression: string, perl: boolean): { added?: string; removed?: string }[] {
  const substitutions: { added?: string; removed?: string }[] = [];
  let index = 0;
  const skipQuoted = () => {
    const quote = expression[index] ?? "";
    index++;
    while (index < expression.length) {
      if (expression[index] === "\\") { index += 2; continue; }
      if (expression[index] === quote) { index++; return; }
      index++;
    }
  };
  while (index < expression.length) {
    const char = expression[index] ?? "";
    if (char === "#") {
      while (index < expression.length && expression[index] !== "\n") index++;
      continue;
    }
    if (char === "'" || char === '"' || (perl && char === "`")) {
      skipQuoted();
      continue;
    }
    if (char === "s" && (index === 0 || !/[A-Za-z0-9_$]/.test(expression[index - 1] ?? ""))) {
      const delimiter = expression[index + 1];
      if (!delimiter || delimiter === "\\" || /\s/.test(delimiter)) { index++; continue; }
      const delimiterPair: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };
      const closing = delimiterPair[delimiter];
      const readPart = (start: number, expectedClosing: string, escapeDelimiter: string): { text: string; next: number } | undefined => {
        let cursor = start;
        let spanStart = start;
        const chunks: string[] = [];
        const closingCode = expectedClosing.charCodeAt(0);
        while (cursor < expression.length) {
          const code = expression.charCodeAt(cursor);
          if (code === 92) {
            if (cursor > spanStart) chunks.push(expression.slice(spanStart, cursor));
            const escaped = expression[cursor + 1];
            if (escaped === undefined) return undefined;
            if (escaped === escapeDelimiter || escaped === expectedClosing) chunks.push(escaped);
            else chunks.push(`\\${escaped}`);
            cursor += 2;
            spanStart = cursor;
            continue;
          }
          if (code === closingCode) {
            if (cursor > spanStart) chunks.push(expression.slice(spanStart, cursor));
            return { text: chunks.join(""), next: cursor + 1 };
          }
          if (code === 10) return undefined;
          cursor++;
        }
        return undefined;
      };
      const oldPart = readPart(index + 2, closing ?? delimiter, closing === undefined ? delimiter : delimiter);
      if (!oldPart) { index += 2; continue; }
      const newPart = closing === undefined
        ? readPart(oldPart.next, delimiter, delimiter)
        : expression[oldPart.next] === delimiter
          ? readPart(oldPart.next + 1, closing, delimiter)
          : undefined;
      if (!newPart) { index = oldPart.next; continue; }
      let cursor = newPart.next;
      let flags = "";
      while (cursor < expression.length && /[A-Za-z]/.test(expression[cursor] ?? "")) {
        flags += expression[cursor];
        cursor++;
      }
      const oldText = oldPart.text;
      const newText = newPart.text;
      const removed = !/[.[\]*+?(){}^$|\\]/.test(oldText) && !(perl && /[@%]/.test(oldText))
        ? unescape(oldText) : undefined;
      const added = !(perl && flags.includes("e")) && !/[&$]|\\[1-9]/.test(newText)
        ? unescape(newText) : undefined;
      substitutions.push({ ...(added === undefined ? {} : { added }), ...(removed === undefined ? {} : { removed }) });
      index = cursor;
      continue;
    }
    index++;
  }
  return substitutions;
}

interface TextEditCommand {
  executable: string;
  words: string[];
}

function inPlaceTextEdit(command: TextEditCommand): ShellEditSummary | undefined {
  const { executable, words } = command;
  const options: { expressions: string[]; files: string[]; inPlace: boolean; unsupported: boolean } = {
    expressions: [],
    files: [],
    inPlace: false,
    unsupported: false,
  };
  const valueAt = (index: number) => shellLiteral(words[index]);
  const positional: string[] = [];
  let index = 0;
  let endOptions = false;
  let expressionsFromOption = false;

  if (executable === "sed") {
    while (index < words.length) {
      const word = words[index] ?? "";
      if (endOptions || word === "-" || !word.startsWith("-")) {
        positional.push(word);
        index++;
        continue;
      }
      if (word === "--") { endOptions = true; index++; continue; }
      if (word.startsWith("--")) {
        const [name = "", inline] = word.slice(2).split("=", 2);
        if (name === "in-place") {
          options.inPlace = true;
          index++;
          continue;
        }
        if (name === "expression") {
          expressionsFromOption = true;
          if (inline !== undefined) {
            const literal = shellLiteral(inline);
            if (literal === undefined) options.unsupported = true;
            else options.expressions.push(literal);
            index++;
          } else {
            const literal = valueAt(index + 1);
            if (literal === undefined) options.unsupported = true;
            else options.expressions.push(literal);
            index += 2;
          }
          continue;
        }
        if (name === "file") {
          expressionsFromOption = true;
          options.unsupported = true;
          index += inline !== undefined ? 1 : 2;
          continue;
        }
        if (name === "line-length") {
          index += inline !== undefined ? 1 : 2;
          continue;
        }
        index++;
        continue;
      }
      let cursor = 1;
      while (cursor < word.length) {
        const option = word[cursor] ?? "";
        if (option === "i") {
          options.inPlace = true;
          const suffix = word.slice(cursor + 1);
          if (suffix === "" && shellLiteral(words[index + 1]) === "") index++;
          cursor = word.length;
          continue;
        }
        if (option === "e" || option === "f" || option === "l") {
          const rest = word.slice(cursor + 1);
          const argument = rest !== "" ? rest : words[index + 1];
          if (option === "e") {
            expressionsFromOption = true;
            const literal = shellLiteral(argument);
            if (literal === undefined) options.unsupported = true;
            else options.expressions.push(literal);
          } else if (option === "f") {
            expressionsFromOption = true;
            options.unsupported = true;
          }
          if (rest === "") index++;
          cursor = word.length;
          continue;
        }
        cursor++;
      }
      index++;
    }
    if (!expressionsFromOption && positional.length > 0) {
      const script = positional.shift() ?? "";
      const literal = shellLiteral(script);
      if (literal === undefined) options.unsupported = true;
      else options.expressions.push(literal);
    }
    options.files = positional;
  } else {
    while (index < words.length) {
      const word = words[index] ?? "";
      if (endOptions || word === "-" || !word.startsWith("-")) {
        positional.push(word);
        index++;
        continue;
      }
      if (word === "--") { endOptions = true; index++; continue; }
      if (word.startsWith("--")) {
        if (word === "--in-place") options.inPlace = true;
        else if (word.startsWith("--in-place=")) options.inPlace = true;
        else if (word === "--eval" || word === "--expression") {
          expressionsFromOption = true;
          const literal = valueAt(index + 1);
          if (literal === undefined) options.unsupported = true;
          else options.expressions.push(literal);
          index++;
        } else if (word.startsWith("--eval=") || word.startsWith("--expression=")) {
          expressionsFromOption = true;
          const literal = shellLiteral(word.slice(word.indexOf("=") + 1));
          if (literal === undefined) options.unsupported = true;
          else options.expressions.push(literal);
        }
        index++;
        continue;
      }
      let cursor = 1;
      while (cursor < word.length) {
        const option = word[cursor] ?? "";
        if (option === "i") {
          options.inPlace = true;
          const rest = word.slice(cursor + 1);
          if (rest === "" || rest.startsWith(".")) {
            cursor = word.length;
            continue;
          }
          cursor++;
          continue;
        }
        if (option === "e" || option === "E") {
          expressionsFromOption = true;
          const rest = word.slice(cursor + 1);
          const literal = rest !== "" ? shellLiteral(rest) : valueAt(index + 1);
          if (literal === undefined) options.unsupported = true;
          else options.expressions.push(literal);
          if (rest === "") index++;
          cursor = word.length;
          continue;
        }
        if (option === "M" || option === "m" || option === "I" || option === "F" || option === "0") {
          const rest = word.slice(cursor + 1);
          if (rest === "") index++;
          cursor = word.length;
          continue;
        }
        cursor++;
      }
      index++;
    }
    if (!expressionsFromOption && positional.length > 0) {
      const script = positional.shift() ?? "";
      const literal = shellLiteral(script);
      if (literal === undefined) options.unsupported = true;
      else options.expressions.push(literal);
    }
    options.files = positional;
  }

  if (!options.inPlace) return undefined;
  const path = onlyPath(options.files.map(shellLiteral));
  const script: ShellEditSummary = path === undefined ? {} : { path };
  if (!options.unsupported) {
    const substitutions = options.expressions.flatMap((expression) => parseSubstitutions(expression, executable === "perl"));
    for (const substitution of substitutions) {
      count(script, "removed", substitution.removed);
      count(script, "added", substitution.added);
    }
  }
  return script;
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

function summarizeCommand(parsed: ParsedCommand): ShellEditSummary | undefined {
  const executable = shellLiteral(parsed.words[0])?.split("/").at(-1) ?? "";
  const python = /^python(?:\d+(?:\.\d+)*)?$/.test(executable);
  let script: ShellEditSummary | undefined;
  if (python || executable === "node") {
    const flag = parsed.words.findIndex((word) => (python ? word === "-c" : word === "-e" || word === "--eval"));
    const raw = flag < 0 ? undefined : parsed.words[flag + 1];
    const body = parsed.heredoc?.body;
    const marker = parsed.heredoc?.marker ?? "";
    const source = body ?? shellLiteral(raw);
    const candidate = source ?? (raw?.startsWith('"') ? raw.slice(1, -1) : undefined);
    if (candidate !== undefined) {
      const expandedHeredoc = body !== undefined && !/^['"]/.test(marker) && /[$`\\]/.test(body);
      if (expandedHeredoc) {
        script = hasWriteApi(body) ? {} : undefined;
      } else {
        script = scriptSummary(candidate, python);
        if (script !== undefined && source === undefined) script = {};
      }
    }
  }
  if (executable === "apply_patch") script = patchSummary(parsed.heredoc?.body ?? shellLiteral(parsed.words[1]));
  if (executable === "sed" || executable === "perl") {
    const textEdit = inPlaceTextEdit({ executable, words: parsed.words.slice(1) });
    if (textEdit !== undefined) script = textEdit;
  }
  const path = shellLiteral(parsed.stdoutTarget);
  if (!parsed.stdout || path === "/dev/null" || path === "/dev/stdout" || path === "/dev/stderr") return script;
  const result: ShellEditSummary = {};
  if (path !== undefined) result.path = path;
  count(result, "added", writeContent(executable, parsed.words.slice(1), parsed.heredoc?.body, parsed.heredoc?.marker));
  return merge(script === undefined ? [result] : [script, result]);
}

export function summarizeShellEdit(command: string): ShellEditSummary | undefined {
  const tokens = tokenizeShell(command);
  const summaries: ShellEditSummary[] = [];
  let current: ShellToken[] = [];
  const flush = () => {
    const parsed = parseCommandTokens(current);
    current = [];
    if (parsed.words.length === 0 && !parsed.stdout && parsed.heredoc === undefined) return;
    const summary = summarizeCommand(parsed);
    if (summary !== undefined) summaries.push(summary);
  };
  for (const token of tokens) {
    if (token.kind === "newline") {
      flush();
      continue;
    }
    if (token.kind === "op") {
      if (token.op === "(" || token.op === ")") {
        flush();
        continue;
      }
      if (token.op === "<<" || token.op === "<<-") {
        current.push(token);
        continue;
      }
      if (/^[0-9]*(?:>|>>|>\||<>|>&|<&|<|&>|&>>)$/.test(token.op)) {
        current.push(token);
        continue;
      }
      flush();
      continue;
    }
    current.push(token);
  }
  flush();
  return merge(summaries);
}
