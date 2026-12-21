import type { Capabilities } from "./personas.ts";

const SHELL_KEYWORDS = new Set([
  "!", "[[", "]]", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function",
  "if", "in", "select", "then", "time", "until", "while", "{", "}",
]);

// Commands that execute operands or code that is not itself in the allowlist.
const COMMAND_LAUNCHERS = new Set([
  ".", "alias", "ash", "awk", "bash", "builtin", "bun", "busybox", "chroot", "command", "csh",
  "dash", "deno", "doas", "enable", "env", "eval", "exec", "fc", "fish", "gawk", "hash", "ionice",
  "ksh", "lua", "luajit", "mawk", "mksh", "nawk", "nice", "node", "nodejs", "nohup", "parallel",
  "perl", "php", "python", "python2", "python3", "ruby", "runuser", "script", "setsid", "sh",
  "source", "stdbuf", "su", "sudo", "tcsh", "tclsh", "timeout", "trap", "unalias", "watch", "wish",
  "xargs", "zsh",
]);

export function reservedBashCommand(name: string): string | undefined {
  const slash = name.lastIndexOf("/");
  const base = slash === -1 ? name : name.slice(slash + 1);
  if (SHELL_KEYWORDS.has(base)) return `bash keyword is not allowed: ${name}`;
  if (COMMAND_LAUNCHERS.has(base)) return `bash command is not allowed because it launches operands: ${name}`;
  return undefined;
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
  function finishWord(): void {
    if (word === null) return;
    const value = word.join("");
    if (position !== "arguments") {
      const reserved = reservedBashCommand(value);
      if (reserved) throw new Error(reserved);
      if (!allowedCommands.has(value)) throw new Error(`bash command is not allowed: ${value || "(empty)"}`);
      position = "arguments";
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
        if (position.startsWith("arguments")) position = operator === ";" || operator === "\n" ? "separator" : "required";
        else if (operator !== "\n") return "expected a literal bash command";
      } else if (isWhitespace(char)) finishWord();
      else if (char === "<" || char === ">" || char === "(" || char === ")" || char === "{" || char === "}") {
        return "bash redirects and control syntax are unavailable with a command allowlist";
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
