// Streaming stripper for terminal escape sequences and control characters. The shared
// implementation lives in tui/text.ts so shell output and TUI text apply the same safety rules.
// Carriage returns are preserved because the progress cleaner uses them to collapse overwritten
// lines.

import { createTerminalStripper } from "../tui/text.ts";

export interface AnsiStripper {
  push(text: string): string;
  flush(): string;
}

export function createAnsiStripper(): AnsiStripper {
  return createTerminalStripper();
}
