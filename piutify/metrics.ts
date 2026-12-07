import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const METRICS_ENTRY = "piutify.session-metrics";

export function sessionMetrics(entries: readonly SessionEntry[]): { elapsed: number; turns: number } {
  let elapsed = 0;
  let turns = 0;
  let start = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type !== "custom" || entry.customType !== METRICS_ENTRY) continue;
    const data = entry.data;
    if (typeof data !== "object" || data === null || !("elapsed" in data) || !("turns" in data)
      || typeof data.elapsed !== "number" || !Number.isFinite(data.elapsed) || data.elapsed < 0
      || typeof data.turns !== "number" || !Number.isSafeInteger(data.turns) || data.turns < 0) continue;
    elapsed = data.elapsed;
    turns = data.turns;
    start = index + 1;
    break;
  }

  const tools = new Map<string, { end: number }>();
  for (let index = start; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      turns++;
      if (!Number.isFinite(message.timestamp)) continue;
      const timestamp = Date.parse(entry.timestamp);
      const window = { end: Number.isFinite(timestamp) ? Math.max(message.timestamp, timestamp) : message.timestamp };
      elapsed += window.end - message.timestamp;
      for (const content of message.content) {
        if (content.type === "toolCall") tools.set(content.id, window);
      }
    } else if (message.role === "toolResult") {
      const window = tools.get(message.toolCallId);
      if (!window) continue;
      const timestamp = Date.parse(entry.timestamp);
      if (Number.isFinite(timestamp) && timestamp > window.end) {
        elapsed += timestamp - window.end;
        window.end = timestamp;
      }
    }
  }
  return { elapsed, turns };
}
