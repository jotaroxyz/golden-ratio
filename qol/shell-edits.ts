export interface ShellEditSummary {
  path?: string;
  added?: number;
  removed?: number;
}

function count(summary: ShellEditSummary, key: "added" | "removed", text: string | undefined): void {
  if (text !== undefined) {
    summary[key] = (summary[key] ?? 0) + (text.match(/\r\n|\r|\n/g)?.length ?? 0) + (/[^\r\n]$/.test(text) ? 1 : 0);
  }
}

function onlyPath(values: Iterable<string | undefined>): string | undefined {
  const unique = new Set(values);
  return unique.size === 1 ? unique.values().next().value : undefined;
}

function merge(summaries: ShellEditSummary[]): ShellEditSummary | undefined {
  const path = onlyPath(summaries.map(({ path }) => path));
  const result: ShellEditSummary = path === undefined ? {} : { path };
  for (const summary of summaries) {
    if (summary.added !== undefined) result.added = (result.added ?? 0) + summary.added;
    if (summary.removed !== undefined) result.removed = (result.removed ?? 0) + summary.removed;
  }
  return summaries.length ? result : undefined;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\n": "", "\r\n": "" };
const unescape = (text: string) => text.replace(/\\(\r\n|[\s\S])/g, (_match, escaped: string) => ESCAPES[escaped] ?? escaped);

// Strings are masked; only balance argument brackets, without interpreting expressions.
function argumentsAt(code: string, start: number) {
  const args: string[] = [];
  const state = { depth: 0, cursor: start };
  for (let index = start; index < code.length; index++) {
    if (state.depth === 0 && (code[index] === "," || code[index] === ")")) {
      args.push(code.slice(state.cursor, index).trim());
      state.cursor = index + 1;
      if (code[index] === ")") return { args, end: state.cursor };
    } else state.depth += "([{".includes(code[index] ?? "") ? 1 : ")]}".includes(code[index] ?? "") ? -1 : 0;
  }
  return { args: [], end: code.length };
}

function scriptSummary(source: string, python: boolean): ShellEditSummary | undefined {
  // Hide strings and comments before looking for script operations.
  const tokens = python
    ? /#[^\n]*|(?:\b([bruf]{1,2}))?("""|'''|["'])((?:\\[\s\S]|(?!\2)[\s\S])*?)(?:(\2)|$)/gi
    : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(["'`])((?:\\[\s\S]|(?!\1)[\s\S])*?)(?:(\1)|$)/g;
  const values = new Map<string, string | undefined>();
  const code = source.replace(tokens, (match, ...groups: (string | undefined)[]) => {
    if (match[0] === "#" || match[0] === "/") return "";
    const quote = String(python ? groups[1] : groups[0]);
    const body = String(python ? groups[2] : groups[1]);
    const prefix = python ? (groups[0] ?? "").toLowerCase() : "";
    const token = `§${values.size}`;
    values.set(
      token,
      (python ? groups[3] : groups[2]) === undefined || prefix.includes("f") || (quote === "`" && body.includes("${"))
        ? undefined
        : prefix.includes("r")
          ? body
          : unescape(body),
    );
    return token;
  });

  const handles = new Map<string, string | undefined>();
  const targets = new Set<string | undefined>();
  const result: ShellEditSummary = {};
  const value = (expression: string | undefined) =>
    values.get(
      /^(?:pathlib\.)?Path\s*\(\s*([^()]*)\s*\)$/.exec(expression?.trim() ?? "")?.[1]?.trim() ?? expression?.trim() ?? "",
    );
  const record = (path: string | undefined, added: string | undefined) => {
    targets.add(path);
    count(result, "added", added);
  };
  const calls = new RegExp(
    [
      String.raw`\b([A-Za-z_$][\w$]*)\s*(?:[+*/%-]=|=(?!=))[ \t]*`,
      String.raw`|(?:(\b(?:pathlib\.)?Path\s*\([^()]*\)|\bopen\s*\([^()]*\)|§\d+|\b[\w$]+(?:\.promises)?)\s*)?`,
      String.raw`\.\s*(replaceAll|replace|write_text|write_bytes|write|writeFileSync|writeFile|appendFileSync|appendFile)\s*\(`,
      String.raw`|\b(open|writeFileSync|writeFile|appendFileSync|appendFile)\s*\(`,
    ].join(""),
    "g",
  );
  for (let match; (match = calls.exec(code));) {
    const name = match[1];
    if (name) {
      const expression = /^[^\n;]*/.exec(code.slice(calls.lastIndex))?.[0] ?? "";
      values.set(name, /[+*/%-]=/.test(match[0]) ? undefined : value(expression));
      handles.delete(name);
      const open = python ? /^open\s*\(/.exec(expression) : null;
      if (open) handles.set(name, value(argumentsAt(expression, open[0].length).args[0]));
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
      record(value(receiver), value(args[0]));
    } else if (method === "write" && python) {
      const open = /^open\s*\(/.exec(receiver ?? "");
      const path = open ? value(argumentsAt(receiver ?? "", open[0].length).args[0]) : handles.get(receiver ?? "");
      if (open || (receiver !== undefined && handles.has(receiver))) record(path, value(args[0]));
    } else if (!python && method !== undefined && /^(?:write|append)File/.test(method)) {
      record(value(args[0]), value(args[1]));
    }
  }
  const path = onlyPath(targets);
  return targets.size === 0 ? undefined : path === undefined ? result : { ...result, path };
}

function shellLiteral(word: string | undefined): string | undefined {
  if (word === undefined) return undefined;
  if (word.startsWith("'") && word.endsWith("'")) return word.slice(1, -1);
  if (!word.startsWith('"') || !word.endsWith('"')) return /[$`\\*?()[\]{}~]/.test(word) ? undefined : word;
  const text = word.slice(1, -1);
  return /(^|[^\\])(?:\\\\)*[$`]/.test(text)
    ? undefined
    : text.replace(/\\([$`"\\])|\\\r?\n/g, (_match: string, escaped: string | undefined) => escaped ?? "");
}

function patchSummary(patch: string | undefined): ShellEditSummary {
  if (patch === undefined || !patch.startsWith("*** Begin Patch")) return {};
  const paths = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)\r?$/gm)].map((match) => match[1]);
  const result: ShellEditSummary = paths.length === 1 && paths[0] !== undefined ? { path: paths[0].trim() } : {};
  for (const match of patch.matchAll(/^([+-])/gm)) {
    if (match[1] === "+") result.added = (result.added ?? 0) + 1;
    else result.removed = (result.removed ?? 0) + 1;
  }
  return result;
}

function redirectSpec(word: string): [file: boolean, stdout: boolean] | undefined {
  const match = /^([0-9]*)(>>?)$/.exec(word);
  return /^[0-9]*>&[0-9-]+$/.test(word)
    ? [false, false]
    : /^&>>?$/.test(word)
      ? [true, true]
      : match
        ? [true, (match[1] || "1") === "1"]
        : undefined;
}

function writeContent(executable: string, args: string[], body: string | undefined, marker: string): string | undefined {
  if (executable === "cat" && body !== undefined) return /^['"]/.test(marker) || !/[$`\\]/.test(body) ? body : undefined;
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

function shellSummary(input: string[], body: string | undefined, marker = ""): ShellEditSummary | undefined {
  const stdout: [has: boolean, target: string | undefined] = [false, undefined];
  const words = input[0] === undefined ? [] : [input[0]];
  for (let index = 1; index < input.length; index++) {
    const word = input[index] ?? "";
    if (word === "<<" || word === "<<-") {
      index++;
      continue;
    }
    const redirect = redirectSpec(word);
    if (redirect === undefined) words.push(word);
    else if (redirect[0]) {
      const target = input[++index];
      stdout[0] ||= redirect[1];
      if (redirect[1]) stdout[1] = target;
    }
  }
  const executable = shellLiteral(words[0])?.split("/").at(-1) ?? "";
  const python = /^python(?:\d+(?:\.\d+)*)?$/.test(executable);
  let script: ShellEditSummary | undefined;
  if (python || executable === "node") {
    const flag = words.findIndex((word) => (python ? word === "-c" : word === "-e" || word === "--eval"));
    const raw = flag < 0 ? undefined : words[flag + 1];
    const source = body ?? shellLiteral(raw);
    const candidate = source ?? (raw?.startsWith('"') ? raw.slice(1, -1) : undefined);
    if (candidate !== undefined) {
      script = scriptSummary(candidate, python);
      if (
        script !== undefined &&
        (source === undefined || (body !== undefined && !/^['"]/.test(marker) && /[$`\\]/.test(body)))
      ) {
        script = {};
      }
    }
  }
  if (executable === "apply_patch") script = patchSummary(body ?? shellLiteral(words[1]));
  if ((executable === "sed" || executable === "perl") && /(?:^|\0)(?:-[^-\0]*i|--in-place(?:=|\0|$))/.test(words.join("\0"))) {
    const expressions: string[] = [];
    const files: string[] = [];
    for (let index = 1; index < words.length; index++) {
      const word = words[index] ?? "";
      if (word === "-i" && shellLiteral(words[index + 1]) === "") {
        index++;
        continue;
      }
      const expression =
        word === "-e" || word === "--expression" || (executable === "perl" && word === "-E")
          ? shellLiteral(words[++index])
          : word.startsWith("--expression=")
            ? shellLiteral(word.slice(13))
            : executable === "perl" && /^-[^-]*[eE]/.test(word)
              ? shellLiteral(word.slice(1).slice(word.slice(1).search(/[eE]/) + 1) || words[++index])
              : undefined;
      const literal = expression === undefined && !word.startsWith("-") ? shellLiteral(word) : undefined;
      if (expression !== undefined) expressions.push(expression);
      else if (literal !== undefined) (executable === "sed" && !expressions.length ? expressions : files).push(literal);
    }
    const path = onlyPath(files);
    script = path === undefined ? {} : { path };
    for (const part of expressions.join(";").split(";")) {
      const text = part.trim();
      const delimiter = text[1];
      if (text[0] !== "s" || !delimiter || /[\w\s\\]/.test(delimiter)) continue;
      const parts = text.slice(2).split(new RegExp(`(?<!\\\\)${delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      if (parts.length < 3) continue;
      const oldText = parts[0]?.split(`\\${delimiter}`).join(delimiter) ?? "";
      const newText = parts[1]?.split(`\\${delimiter}`).join(delimiter) ?? "";
      if (!/[.[\]*+?(){}^$|]/.test(oldText)) count(script, "removed", unescape(oldText));
      if (!/[&$]|\\[1-9]/.test(newText)) count(script, "added", unescape(newText));
    }
  }
  const path = shellLiteral(stdout[1]);
  if (!stdout[0] || path === "/dev/null" || path === "/dev/stdout" || path === "/dev/stderr") return script;
  const result: ShellEditSummary = {};
  if (path !== undefined) result.path = path;
  count(result, "added", writeContent(executable, words.slice(1), body, marker));
  return merge(script === undefined ? [result] : [script, result]);
}

export function summarizeShellEdit(command: string): ShellEditSummary | undefined {
  const tokens = /#[^\n]*|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[0-9]*>&[0-9-]+|&>>?|(?:[0-9]+)?>>?|<<-?|[^\s'"<>;&|]+|[;&|\n]/g;
  const summaries: ShellEditSummary[] = [];
  let words: string[] = [];
  for (let match; (match = tokens.exec(command + "\n"));) {
    if (match[0].startsWith("#")) continue;
    if (!/^[;&|\n]$/.test(match[0])) {
      words.push(match[0]);
      continue;
    }
    let body: string | undefined;
    const heredoc = words.findIndex((token) => token === "<<" || token === "<<-");
    const marker = shellLiteral(words[heredoc + 1]);
    if (match[0] === "\n" && heredoc >= 0 && marker !== undefined && /^\w+$/.test(marker)) {
      const end = new RegExp(`^${words[heredoc] === "<<-" ? "\\t*" : ""}${marker}\\r?$`, "gm");
      end.lastIndex = tokens.lastIndex;
      const closing = end.exec(command);
      if (closing) {
        body = command.slice(tokens.lastIndex, closing.index);
        if (words[heredoc] === "<<-") body = body.replace(/^\t/gm, "");
        tokens.lastIndex = end.lastIndex;
      }
    }
    const summary = shellSummary(words, body, words[heredoc + 1]);
    if (summary !== undefined) summaries.push(summary);
    words = [];
  }
  return merge(summaries);
}
