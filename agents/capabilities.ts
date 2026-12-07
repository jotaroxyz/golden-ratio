import type { Capabilities } from "./personas.ts";

// a deliberately small shell grammar: literal commands, quoted arguments, and lists/pipelines.
export function checkBash(command: string, allowed: readonly string[]): string | undefined {
  let quote = "";
  let word = "";
  let started = false;
  const state: { position: "empty" | "arguments" | "separator" | "required" } = { position: "empty" };
  const finishWord = (): string | undefined => {
    if (!started) return;
    if (state.position !== "arguments") {
      if (!allowed.includes(word)) return `bash command is not allowed: ${word || "(empty)"}`;
      state.position = "arguments";
    }
    word = "";
    started = false;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index);
    if (char === "\0") return "bash does not accept NUL bytes";
    if (quote === "'") {
      if (char === "'") quote = "";
      else word += char;
      continue;
    }
    if (char === "\\") {
      const next = command[++index];
      if (next === undefined) return "unfinished bash escape";
      if (next === "\n") continue;
      if (quote === '"' && !['$', '`', '"', "\\"].includes(next)) word += "\\";
      word += next;
      started = true;
      continue;
    }
    if (char === "$" || char === "`") return "bash expansions are unavailable with a command allowlist";
    if (quote === '"') {
      if (char === '"') quote = "";
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === "#" && !started) {
      while (index < command.length && command[index] !== "\n") index++;
      index--;
    } else if (char === "\n" || char === ";" || char === "|" || char === "&") {
      const error = finishWord();
      if (error) return error;
      const operator = command[index + 1] === char && (char === "|" || char === "&") ? char + command[++index] : char;
      if (operator === "&") return "background bash commands are unavailable with a command allowlist";
      if (state.position !== "arguments" && operator !== "\n") return "expected a literal bash command";
      if (state.position === "arguments") state.position = operator === ";" || operator === "\n" ? "separator" : "required";
    } else if (/\s/.test(char)) {
      const error = finishWord();
      if (error) return error;
    } else if ("<>(){}".includes(char)) {
      return "bash redirects and control syntax are unavailable with a command allowlist";
    } else {
      if (state.position !== "arguments" && "*?[]~!=".includes(char)) return "bash command names must be literal";
      word += char;
      started = true;
    }
  }
  if (quote) return "unclosed bash quote";
  const error = finishWord();
  if (error) return error;
  if (state.position === "empty" || state.position === "required") return "expected a literal bash command";
}

export function checkTool(capabilities: Capabilities, name: string, input: Record<string, unknown>): string | undefined {
  if (capabilities.tools && !capabilities.tools.includes(name)) return `tool is not allowed by this persona: ${name}`;
  if (name === "bash" && capabilities.bash) {
    return typeof input.command === "string" ? checkBash(input.command, capabilities.bash) : "bash command must be a string";
  }
}
