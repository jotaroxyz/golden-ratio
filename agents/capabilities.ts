import { realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Capabilities } from "./personas.ts";

const SHELL_KEYWORDS = new Set([
  "!", "[[", "]]", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function",
  "if", "in", "select", "then", "time", "until", "while", "{", "}",
]);

interface ArgumentState {
  options: boolean;
}

type ArgumentRule = (arg: string, state: ArgumentState) => string | undefined;

const ANY_ARGUMENTS: ArgumentRule = () => undefined;

const PRINTF_RULE: ArgumentRule = (arg, state) => {
  if (!state.options) return undefined;
  if (arg === "--") {
    state.options = false;
    return undefined;
  }
  if (arg.startsWith("-v")) return "bash printf -v is not available in restricted mode";
  if (!arg.startsWith("-")) state.options = false;
  return undefined;
};

const FIND_FORBIDDEN_OPTIONS = new Set([
  "-delete", "-exec", "-execdir", "-fls", "-fprint", "-fprint0", "-fprintf", "-ok", "-okdir",
]);
const FIND_RULE: ArgumentRule = (arg) => FIND_FORBIDDEN_OPTIONS.has(arg)
  ? `bash find option is not available in restricted mode: ${arg}`
  : undefined;

function rejectOutputLongOption(name: string): ArgumentRule {
  return (arg, state) => {
    if (!state.options) return undefined;
    if (arg === "--") {
      state.options = false;
      return undefined;
    }
    if (!arg.startsWith("--")) return undefined;
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    return flag === name || (flag.length > 2 && name.startsWith(flag))
      ? `bash option is not available in restricted mode: ${arg}`
      : undefined;
  };
}

const SORT_RULE: ArgumentRule = (arg, state) => {
  if (!state.options) return undefined;
  if (arg === "--") {
    state.options = false;
    return undefined;
  }
  const long = rejectOutputLongOption("--output")(arg, state);
  if (long) return long;
  const compress = rejectOutputLongOption("--compress-program")(arg, state);
  if (compress) return compress;
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1 && arg.slice(1).includes("o")) {
    return `bash option is not available in restricted mode: ${arg}`;
  }
  return undefined;
};

const FILE_RULE: ArgumentRule = (arg, state) => {
  if (!state.options) return undefined;
  if (arg === "--") {
    state.options = false;
    return undefined;
  }
  const long = rejectOutputLongOption("--compile")(arg, state);
  if (long) return long;
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1 && arg.slice(1).includes("C")) {
    return `bash option is not available in restricted mode: ${arg}`;
  }
  return undefined;
};

// Restricted bash is a positive, vetted command table. A command that is not listed here
// cannot run in restricted mode, so an unlisted binary cannot become an escape hatch; vetted
// commands with operand-executing options reject those options explicitly.
const VETTED_COMMANDS = new Map<string, ArgumentRule>([
  ["basename", ANY_ARGUMENTS],
  ["cat", ANY_ARGUMENTS],
  ["cmp", ANY_ARGUMENTS],
  ["comm", ANY_ARGUMENTS],
  ["cut", ANY_ARGUMENTS],
  ["date", ANY_ARGUMENTS],
  ["df", ANY_ARGUMENTS],
  ["diff", ANY_ARGUMENTS],
  ["dirname", ANY_ARGUMENTS],
  ["du", ANY_ARGUMENTS],
  ["echo", ANY_ARGUMENTS],
  ["egrep", ANY_ARGUMENTS],
  ["false", ANY_ARGUMENTS],
  ["fgrep", ANY_ARGUMENTS],
  ["file", FILE_RULE],
  ["find", FIND_RULE],
  ["fmt", ANY_ARGUMENTS],
  ["fold", ANY_ARGUMENTS],
  ["grep", ANY_ARGUMENTS],
  ["head", ANY_ARGUMENTS],
  ["hexdump", ANY_ARGUMENTS],
  ["join", ANY_ARGUMENTS],
  ["ls", ANY_ARGUMENTS],
  ["nl", ANY_ARGUMENTS],
  ["od", ANY_ARGUMENTS],
  ["paste", ANY_ARGUMENTS],
  ["printf", PRINTF_RULE],
  ["pwd", ANY_ARGUMENTS],
  ["readlink", ANY_ARGUMENTS],
  ["realpath", ANY_ARGUMENTS],
  ["seq", ANY_ARGUMENTS],
  ["sort", SORT_RULE],
  ["stat", ANY_ARGUMENTS],
  ["strings", ANY_ARGUMENTS],
  ["tail", ANY_ARGUMENTS],
  ["tr", ANY_ARGUMENTS],
  ["true", ANY_ARGUMENTS],
  ["uniq", ANY_ARGUMENTS],
  ["wc", ANY_ARGUMENTS],
]);

function baseCommand(name: string): string {
  const slash = name.lastIndexOf("/");
  return slash === -1 ? name : name.slice(slash + 1);
}

export function reservedBashCommand(name: string): string | undefined {
  const base = baseCommand(name);
  if (SHELL_KEYWORDS.has(base)) return `bash keyword is not allowed: ${name}`;
  if (!VETTED_COMMANDS.has(base)) return `bash command is not allowed in restricted mode: ${name}`;
  return undefined;
}

function commandRule(name: string): ArgumentRule {
  return VETTED_COMMANDS.get(baseCommand(name)) ?? ANY_ARGUMENTS;
}

const allowedSets = new WeakMap<readonly string[], Set<string>>();

function allowedSet(allowed: readonly string[]): Set<string> {
  let set = allowedSets.get(allowed);
  if (!set) {
    set = new Set(allowed);
    allowedSets.set(allowed, set);
  }
  return set;
}

function isWhitespace(char: string): boolean {
  if (char === " " || char === "\t" || char === "\r" || char === "\n" || char === "\f" || char === "\v") return true;
  return char.charCodeAt(0) > 127 && /\s/.test(char);
}

// a deliberately small shell grammar: literal commands, quoted arguments, and lists/pipelines.
export function checkBash(command: string, allowed: readonly string[]): string | undefined {
  const allowedCommands = allowedSet(allowed);
  let quote = "";
  let word: string[] | null = null;
  let position: "empty" | "arguments" | "separator" | "required" = "empty";
  let rule: ArgumentRule | undefined;
  let argumentState: ArgumentState = { options: true };
  function finishWord(): void {
    if (word === null) return;
    const value = word.join("");
    if (position !== "arguments") {
      const reserved = reservedBashCommand(value);
      if (reserved) throw new Error(reserved);
      if (!allowedCommands.has(value)) throw new Error(`bash command is not allowed: ${value || "(empty)"}`);
      position = "arguments";
      rule = commandRule(value);
      argumentState = { options: true };
    } else if (rule) {
      const reason = rule(value, argumentState);
      if (reason) throw new Error(reason);
    }
    word = null;
  }

  try {
    for (let index = 0; index < command.length; index++) {
      const char = command.charAt(index);
      if (char === "\0") return "bash does not accept NUL bytes";
      if (quote && !(quote === '"' && (char === "\\" || char === "$" || char === "`"))) {
        if (char === quote) quote = "";
        else (word ??= []).push(char);
        continue;
      }
      if (char === "\\") {
        const next = command[++index];
        if (next === undefined) return "unfinished bash escape";
        if (next === "\n") continue;
        if (quote === '"' && !(next === "$" || next === "`" || next === '"' || next === "\\")) (word ??= []).push("\\");
        (word ??= []).push(next);
        continue;
      }
      if (char === "$" || char === "`") return "bash expansions are unavailable with a command allowlist";
      if (char === "'" || char === '"') {
        quote = char;
        word ??= [];
      } else if (char === "#" && word === null) {
        while (index < command.length && command[index] !== "\n") index++;
        index--;
      } else if (char === "\n" || char === ";" || char === "|" || char === "&") {
        finishWord();
        const operator = command[index + 1] === char && (char === "|" || char === "&") ? char + command[++index] : char;
        if (operator === "&") return "background bash commands are unavailable with a command allowlist";
        rule = undefined;
        if (position.startsWith("arguments")) position = operator === ";" || operator === "\n" ? "separator" : "required";
        else if (operator !== "\n") return "expected a literal bash command";
      } else if (isWhitespace(char)) finishWord();
      else if (char === "<" || char === ">" || char === "(" || char === ")" || char === "{" || char === "}") {
        return "bash redirects and control syntax are unavailable with a command allowlist";
      } else if (position.startsWith("arguments") && (char === "*" || char === "?" || char === "[" || char === "]" || char === "~")) {
        return "bash globs and tilde expansion are unavailable with a command allowlist";
      } else {
        if (!position.startsWith("arguments") && (char === "*" || char === "?" || char === "[" || char === "]" || char === "~" || char === "!" || char === "=")) {
          return "bash command names must be literal";
        }
        (word ??= []).push(char);
      }
    }
    if (quote) return "unclosed bash quote";
    finishWord();
    if (position === "empty" || position === "required") return "expected a literal bash command";
  } catch (error) { return (error as Error).message; }
  return undefined;
}

export function checkTool(capabilities: Capabilities, name: string, input: Record<string, unknown>): string | undefined {
  if (capabilities.tools && !capabilities.tools.includes(name)) return `tool is not allowed by this persona: ${name}`;
  return name !== "bash" || !capabilities.bash ? undefined
    : typeof input.command !== "string" ? "bash command must be a string" : checkBash(input.command, capabilities.bash);
}

function intersectList(parent: readonly string[] | null, child: readonly string[] | null): string[] | null {
  if (parent === null) return child === null ? null : [...new Set(child)];
  if (child === null) return [...new Set(parent)];
  const allowed = new Set(parent);
  return [...new Set(child.filter((name) => allowed.has(name)))];
}

/** Intersect parent and child restrictions; null on either side means unrestricted on that axis. */
export function intersectCapabilities(parent: Capabilities | undefined, child: Capabilities): Capabilities {
  if (!parent) return { tools: intersectList(null, child.tools), bash: intersectList(null, child.bash) };
  return {
    tools: intersectList(parent.tools, child.tools),
    bash: intersectList(parent.bash, child.bash),
  };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function pathWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function directoryIsTrusted(path: string): boolean {
  let info;
  try {
    info = statSync(path);
  } catch {
    return false;
  }
  if (!info.isDirectory()) return false;
  const mode = info.mode;
  if ((mode & 0o002) !== 0) return false;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const groups = new Set<number>(process.getgroups?.() ?? []);
  if (gid !== undefined) groups.add(gid);
  if (groups.has(info.gid) && (mode & 0o020) !== 0) return false;
  if (uid === undefined) return false;
  if (uid !== 0 && info.uid === uid) return false;
  if (uid === 0) {
    const privateRoots = [tmpdir(), homedir(), getAgentDir(), process.cwd()].map(canonicalPath);
    for (const root of privateRoots) {
      if (path === root) return false;
      if (dirname(root) === root) continue;
      if (pathWithin(root, path)) return false;
    }
  }
  return true;
}

/** Build a PATH containing only directories the current user cannot modify, excluding the SDK bin dir. */
export function restrictedBashPath(envPath = process.env.PATH ?? ""): string {
  const binDir = canonicalPath(join(getAgentDir(), "bin"));
  const trusted: string[] = [];
  const seen = new Set<string>();
  for (const entry of envPath.split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    let canonical: string;
    try {
      canonical = realpathSync(entry);
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    if (canonical === binDir || pathWithin(binDir, canonical)) continue;
    if (!directoryIsTrusted(canonical)) continue;
    trusted.push(canonical);
  }
  return trusted.join(delimiter);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Prefix a validated restricted command with an export of the sanitized trusted PATH. */
export function restrictedBashCommand(command: string): string {
  return `PATH=${shellQuote(restrictedBashPath())}; export PATH; ${command}`;
}

const preparedBashInputs = new WeakMap<Record<string, unknown>, { original: string; prepared: string }>();

/**
 * Enforce capabilities for one tool call. Restricted bash is validated first and then its
 * input.command is rewritten in place to run with the sanitized trusted PATH. Returns a block
 * reason when the call is not allowed.
 */
export function guardToolCall(capabilities: Capabilities, name: string, input: Record<string, unknown>): string | undefined {
  const recorded = name === "bash" && capabilities.bash ? preparedBashInputs.get(input) : undefined;
  const command = input.command;
  const original = recorded && command === recorded.prepared ? recorded.original : command;
  const candidate = recorded && command === recorded.prepared ? { ...input, command: original } : input;
  const reason = checkTool(capabilities, name, candidate);
  if (reason) return reason;
  if (name === "bash" && capabilities.bash && typeof original === "string") {
    const prepared = restrictedBashCommand(original);
    input.command = prepared;
    preparedBashInputs.set(input, { original, prepared });
  }
  return undefined;
}
