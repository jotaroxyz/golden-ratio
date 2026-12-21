import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_EXCERPT_CHARS = 500;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint"
      ? value.toString()
      : typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? JSON.stringify(value)
        : "null";
  }
  const record = value as Record<string, unknown>;
  return Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : `{${Object.keys(record)
        .sort()
        .flatMap((key) => (record[key] === undefined ? [] : [`${JSON.stringify(key)}:${canonical(record[key])}`]))
        .join(",")}}`;
}

/** Block immediate retries of an identical tool call after it failed. */
export function registerRepeatGuard(pi: ExtensionAPI, enabled: () => boolean = () => true) {
  let failure: readonly [key: string, excerpt: string] | undefined;
  const reset = () => void (failure = undefined);
  const active = () => {
    if (enabled()) return true;
    reset();
    return false;
  };

  pi.on("input", reset);
  pi.on("tool_result", (event) => {
    if (!active()) return;
    if (event.isError) {
      const text = (event.content as readonly { type: string; text?: string }[])
        .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
        .join("\n")
        .trim();
      const excerpt = !text
        ? "(no error text)"
        : text.length > MAX_EXCERPT_CHARS
          ? `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...`
          : text;
      failure = [`${event.toolName}\0${canonical(event.input)}`, excerpt];
    } else reset();
  });
  pi.on("tool_call", (event) => {
    if (!active() || !failure || `${event.toolName}\0${canonical(event.input)}` !== failure[0]) return;
    return {
      block: true,
      reason: `The same ${event.toolName} call with identical arguments already failed. Previous error:\n${failure[1]}\nChange the arguments or approach before retrying.`,
    };
  });
  return { reset };
}
