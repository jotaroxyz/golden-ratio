import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_EXCERPT_CHARS = 500;

function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
  return `{${entries.join(",")}}`;
}

function failureKey(toolName: string, input: unknown): string {
  return `${toolName}\0${canonical(input)}`;
}

function errorExcerpt(content: readonly { type: string; text?: string }[]): string {
  const text = content
    .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
    .join("\n")
    .trim();
  if (!text) return "(no error text)";
  return text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...` : text;
}

function blockReason(toolName: string, excerpt: string): string {
  return `The same ${toolName} call with identical arguments already failed. Previous error:\n${excerpt}\nChange the arguments or approach before retrying.`;
}

/** Block immediate retries of an identical tool call after it failed. */
export function registerRepeatGuard(pi: ExtensionAPI, enabled: () => boolean = () => true): { reset(): void } {
  let failure: { key: string; excerpt: string } | undefined;

  const reset = () => {
    failure = undefined;
  };

  pi.on("input", () => {
    reset();
  });
  pi.on("tool_result", (event) => {
    if (!enabled()) {
      reset();
      return;
    }
    if (event.isError) {
      failure = { key: failureKey(event.toolName, event.input), excerpt: errorExcerpt(event.content) };
    } else {
      reset();
    }
  });
  pi.on("tool_call", (event) => {
    if (!enabled()) {
      reset();
      return;
    }
    if (!failure || failureKey(event.toolName, event.input) !== failure.key) return;
    return { block: true, reason: blockReason(event.toolName, failure.excerpt) };
  });

  return { reset };
}
