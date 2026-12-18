export interface ShellEditSummary {
  path?: string;
  added?: number;
  removed?: number;
}

type Count = "added" | "removed";

function lines(text: string): number {
  text = text.replace(/\r\n?/g, "\n");
  return text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
}

function count(summary: ShellEditSummary, key: Count, text: string | undefined): void {
  if (text !== undefined) summary[key] = (summary[key] ?? 0) + lines(text);
}

function onlyPath(values: Iterable<string | undefined>): string | undefined {
  const unique = new Set(values);
  const [path] = unique;
  return unique.size === 1 ? path : undefined;
}

function merge(summaries: ShellEditSummary[]): ShellEditSummary | undefined {
  if (!summaries.length) return undefined;
  const result: ShellEditSummary = {};
  const path = onlyPath(summaries.map((s) => s.path));
  if (path !== undefined) result.path = path;
  for (const summary of summaries) {
    for (const key of ["added", "removed"] as const) {
      if (summary[key] !== undefined) result[key] = (result[key] ?? 0) + summary[key];
    }
  }
  return result;
}

function unescape(text: string): string {
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\n": "", "\r\n": "" };
  return text.replace(/\\(\r\n|[\s\S])/g, (_match: string, escaped: string) => escapes[escaped] ?? escaped);
}

// hide strings and comments before looking for script operations.
function mask(source: string, python: boolean): { code: string; values: Map<string, string | undefined> } {
  const tokens = python ? /#[^\n]*|(?:\b([bruf]{1,2}))?("""|'''|["'])/gi : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(["'`])/g;
  const values = new Map<string, string | undefined>();
  const parts: string[] = [];
  let cursor = 0;
  for (let match; (match = tokens.exec(source));) {
    parts.push(source.slice(cursor, match.index));
    const quote = match[python ? 2 : 1];
    cursor = tokens.lastIndex;
    if (!quote) continue;
    const start = cursor;
    while (cursor < source.length && !source.startsWith(quote, cursor)) {
      cursor += source[cursor] === "\\" ? 2 : 1;
    }
    const body = source.slice(start, cursor);
    const prefix = python ? (match[1] ?? "").toLowerCase() : "";
    const token = `§${values.size}`;
    const dynamic = cursor >= source.length || prefix.includes("f") || (quote === "`" && body.includes("${"));
    values.set(token, dynamic ? undefined : prefix.includes("r") ? body : unescape(body));
    parts.push(token);
    cursor = Math.min(source.length, cursor + quote.length);
    tokens.lastIndex = cursor;
  }
  parts.push(source.slice(cursor));
  return { code: parts.join(""), values };
}

// strings are masked; only balance argument brackets, without interpreting expressions.
function argumentsAt(code: string, start: number): { args: string[]; end: number } {
  const args: string[] = [];
  let depth = 0;
  let cursor = start;
  for (let index = start; index < code.length; index++) {
    const char = code[index];
    if (char === ")" && depth === 0) return { args: [...args, code.slice(cursor, index).trim()], end: index + 1 };
    if (char === "," && depth === 0) {
      args.push(code.slice(cursor, index).trim());
      cursor = index + 1;
    } else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
  }
  return { args: [], end: code.length };
}

function scriptSummary(source: string, python: boolean): ShellEditSummary | undefined {
  const { code, values } = mask(source, python);
  const handles = new Map<string, string | undefined>();
  const targets = new Set<string | undefined>();
  const result: ShellEditSummary = {};
  const value = (expression: string | undefined): string | undefined => {
    const text = expression?.trim() ?? "";
    const path = /^(?:pathlib\.)?Path\s*\(\s*([^()]*)\s*\)$/.exec(text);
    return values.get(path ? (path[1] ?? "").trim() : text);
  };
  const calls = /\b([A-Za-z_$][\w$]*)\s*(?:[+*/%-]=|=(?!=))[ \t]*|(?:(\b(?:pathlib\.)?Path\s*\([^()]*\)|\bopen\s*\([^()]*\)|§\d+|\b[\w$]+(?:\.promises)?)\s*)?\.\s*(replaceAll|replace|write_text|write_bytes|write|writeFileSync|writeFile|appendFileSync|appendFile)\s*\(|\b(open|writeFileSync|writeFile|appendFileSync|appendFile)\s*\(/g;
  for (let match; (match = calls.exec(code));) {
    const name = match[1];
    if (name) {
      const expression = /^[^\n;]*/.exec(code.slice(calls.lastIndex))?.[0] ?? "";
      values.set(name, /[+*/%-]=/.test(match[0]) ? undefined : value(expression));
      handles.delete(name);
      const open = /^open\s*\(/.exec(expression);
      if (python && open) handles.set(name, value(argumentsAt(expression, open[0].length).args[0]));
      continue;
    }
    const receiver = match[2]?.trim();
    const method = match[3] ?? match[4];
    const { args, end } = argumentsAt(code, calls.lastIndex);
    if (method === "replace" || method === "replaceAll") {
      count(result, "removed", value(args[0]));
      count(result, "added", value(args[1]));
    } else if (method === "open" && python) {
      const path = value(args[0]);
      if (/^[wax]/.test(value(args[1]) ?? "")) targets.add(path);
      const alias = /^\s+as\s+([A-Za-z_]\w*)/.exec(code.slice(end))?.[1];
      if (alias) handles.set(alias, path);
    } else if (method === "write_text" || method === "write_bytes") {
      targets.add(value(receiver));
      count(result, "added", value(args[0]));
    } else if (method === "write" && python) {
      const open = /^open\s*\(/.exec(receiver ?? "");
      if (open || (receiver !== undefined && handles.has(receiver))) {
        targets.add(open ? value(argumentsAt(receiver ?? "", open[0].length).args[0]) : handles.get(receiver ?? ""));
        count(result, "added", value(args[0]));
      }
    } else if (!python && method !== undefined && /^(?:write|append)File/.test(method)) {
      targets.add(value(args[0]));
      count(result, "added", value(args[1]));
    }
  }
  if (!targets.size) return undefined;
  const path = onlyPath(targets);
  if (path !== undefined) result.path = path;
  return result;
}

function shellLiteral(word: string | undefined): string | undefined {
  if (word === undefined) return undefined;
  if (word.startsWith("'") && word.endsWith("'")) return word.slice(1, -1);
  if (word.startsWith('"') && word.endsWith('"')) {
    const text = word.slice(1, -1);
    if (/(^|[^\\])(?:\\\\)*[$`]/.test(text)) return undefined;
    return text.replace(/\\([$`"\\])|\\\r?\n/g, (_match: string, escaped: string | undefined) => escaped ?? "");
  }
  return /[$`\\*?()[\]{}~]/.test(word) ? undefined : word;
}

function patchSummary(patch: string | undefined): ShellEditSummary {
  if (patch === undefined || !patch.startsWith("*** Begin Patch")) return {};
  const paths = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)\r?$/gm)].map((match) => match[1]);
  const result: ShellEditSummary = {};
  if (paths.length === 1 && paths[0] !== undefined) result.path = paths[0].trim();
  for (const line of patch.split("\n")) {
    if (line.startsWith("+")) result.added = (result.added ?? 0) + 1;
    if (line.startsWith("-")) result.removed = (result.removed ?? 0) + 1;
  }
  return result;
}

function substitution(expression: string, result: ShellEditSummary): void {
  const delimiter = expression[1];
  if (expression[0] !== "s" || !delimiter || /[\w\s\\]/.test(delimiter)) return;
  const parts: string[] = [];
  let part = "";
  for (let index = 2; index < expression.length; index++) {
    const char = expression[index] ?? "";
    if (char === "\\" && expression[index + 1] === delimiter) {
      part += delimiter;
      index++;
    } else if (char === delimiter) {
      parts.push(part);
      part = "";
      if (parts.length === 2) break;
    } else part += char;
  }
  if (parts.length !== 2) return;
  const [oldText = "", newText = ""] = parts;
  if (!/[.[\]*+?(){}^$|]/.test(oldText)) count(result, "removed", unescape(oldText));
  if (!/[&$]|\\[1-9]/.test(newText)) count(result, "added", unescape(newText));
}

function redirectSpec(word: string): { file: boolean; stdout: boolean } | undefined {
  if (/^[0-9]*>&[0-9-]+$/.test(word)) return { file: false, stdout: false };
  if (/^&>>?$/.test(word)) return { file: true, stdout: true };
  const match = /^([0-9]*)(>>?)$/.exec(word);
  if (!match) return undefined;
  return { file: true, stdout: (match[1] || "1") === "1" };
}

function shellSummary(input: string[], body?: string): ShellEditSummary | undefined {
  const markerIndex = input.findIndex((word) => word === "<<" || word === "<<-");
  const marker = markerIndex < 0 ? "" : (input[markerIndex + 1] ?? "");
  let stdoutRedirect: string | undefined;
  let hasStdoutRedirect = false;
  const words: string[] = input[0] === undefined ? [] : [input[0]];
  for (let index = 1; index < input.length; index++) {
    const word = input[index] ?? "";
    if (word === "<<" || word === "<<-") {
      index++;
      continue;
    }
    const redirect = redirectSpec(word);
    if (redirect !== undefined) {
      if (redirect.file) {
        const target = input[index + 1];
        index++;
        if (redirect.stdout) {
          hasStdoutRedirect = true;
          stdoutRedirect = target;
        }
      }
      continue;
    }
    words.push(word);
  }
  const executable = shellLiteral(words[0])?.split("/").at(-1) ?? "";
  const python = /^python(?:\d+(?:\.\d+)*)?$/.test(executable);
  const node = executable === "node";
  let script: ShellEditSummary | undefined;
  if (python || node) {
    const flag = words.findIndex((word) => python ? word === "-c" : word === "-e" || word === "--eval");
    const raw = flag < 0 ? undefined : words[flag + 1];
    const source = body ?? shellLiteral(raw);
    const dynamic = source === undefined || (body !== undefined && !/^['"]/.test(marker) && /[$`\\]/.test(body));
    const candidate = source ?? (raw?.startsWith('"') ? raw.slice(1, -1) : undefined);
    if (candidate !== undefined) {
      script = scriptSummary(candidate, python);
      if (dynamic && script !== undefined) script = {};
    }
  }
  if (executable === "apply_patch") script = patchSummary(body ?? shellLiteral(words[1]));
  if ((executable === "sed" || executable === "perl") && words.some((word) => /^-(?:[^-]*i|-in-place(?:=|$))/.test(word))) {
    script = {};
    const expressions: string[] = [];
    const files: string[] = [];
    for (let index = 1; index < words.length; index++) {
      const word = words[index] ?? "";
      if (word === "-i" && shellLiteral(words[index + 1]) === "") {
        index++;
      } else if (word === "-e" || word === "--expression" || (executable === "perl" && word === "-E")) {
        const expression = shellLiteral(words[++index]);
        if (expression !== undefined) expressions.push(expression);
      } else if (word.startsWith("--expression=")) {
        const expression = shellLiteral(word.slice(13));
        if (expression !== undefined) expressions.push(expression);
      } else if (executable === "perl" && /^-[^-]*[eE]/.test(word)) {
        const bundle = word.slice(1);
        const flag = bundle.search(/[eE]/);
        const attached = bundle.slice(flag + 1);
        const expression = shellLiteral(attached || words[++index]);
        if (expression !== undefined) expressions.push(expression);
      } else if (!word.startsWith("-")) {
        const literal = shellLiteral(word);
        if (executable === "sed" && !expressions.length) {
          if (literal !== undefined) expressions.push(literal);
        } else if (literal !== undefined) files.push(literal);
      }
    }
    const path = onlyPath(files);
    if (path !== undefined) script.path = path;
    for (const expression of expressions) {
      for (const part of expression.split(";")) substitution(part.trim(), script);
    }
  }
  if (!hasStdoutRedirect) return script;
  const result: ShellEditSummary = {};
  const path = shellLiteral(stdoutRedirect);
  if (path === "/dev/null" || path === "/dev/stdout" || path === "/dev/stderr") return script;
  if (path !== undefined) result.path = path;
  const args = words.slice(1);
  let content: string | undefined;
  if (executable === "cat" && body !== undefined) {
    if (/^['"]/.test(marker) || !/[$`\\]/.test(body)) content = body;
  } else if (executable === "echo" || executable === "printf") {
    const literals = args.map(shellLiteral);
    if (literals.every((literal) => literal !== undefined)) {
      if (executable === "echo") {
        const newline = literals[0] === "-n" ? "" : "\n";
        if (literals[0] === "-n") literals.shift();
        if (!literals[0]?.startsWith("-")) content = literals.join(" ") + newline;
      } else {
        const [format = "", ...values] = literals;
        if (!format.includes("%")) content = unescape(format);
        else if (/^%[sb](?:\\n)?$/.test(format)) {
          content = values.map((text) => (format.startsWith("%b") ? unescape(text) : text) + (format.endsWith("\\n") ? "\n" : "")).join("");
        }
      }
    }
  }
  count(result, "added", content);
  return merge(script === undefined ? [result] : [script, result]);
}

export function summarizeShellEdit(command: string): ShellEditSummary | undefined {
  const tokens = /#[^\n]*|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[0-9]*>&[0-9-]+|&>>?|(?:[0-9]+)?>>?|<<-?|[^\s'"<>;&|]+|[;&|\n]/g;
  const summaries: ShellEditSummary[] = [];
  let words: string[] = [];
  for (let match; (match = tokens.exec(command));) {
    const word = match[0];
    if (word.startsWith("#")) continue;
    if (!/^[;&|\n]$/.test(word)) {
      words.push(word);
      continue;
    }
    let body: string | undefined;
    const heredoc = words.findIndex((token) => token === "<<" || token === "<<-");
    const marker = shellLiteral(words[heredoc + 1]);
    if (word === "\n" && heredoc >= 0 && marker !== undefined && /^\w+$/.test(marker)) {
      const end = new RegExp(`^${words[heredoc] === "<<-" ? "\\t*" : ""}${marker}\\r?$`, "gm");
      end.lastIndex = tokens.lastIndex;
      const closing = end.exec(command);
      if (closing) {
        body = command.slice(tokens.lastIndex, closing.index);
        if (words[heredoc] === "<<-") body = body.replace(/^\t/gm, "");
        tokens.lastIndex = end.lastIndex;
      }
    }
    const summary = shellSummary(words, body);
    if (summary !== undefined) summaries.push(summary);
    words = [];
  }
  const last = shellSummary(words);
  if (last !== undefined) summaries.push(last);
  return merge(summaries);
}
