import { createProgressCleaner } from "./progress.ts";
import { createRepeatFolder } from "./repeats.ts";
import { createTerminalStripper } from "../tui/text.ts";

export interface ShellOutput {
  push(data: Buffer | string): void;
  flush(): void;
}

/** Streaming shell output pipeline: UTF-8 decode, ANSI strip, progress cleanup, repeat folding. */
export function createShellOutput(onData: (data: Buffer) => void): ShellOutput {
  const decoder = new TextDecoder();
  const ansi = createTerminalStripper();
  const progress = createProgressCleaner();
  const repeats = createRepeatFolder();
  const emit = (text: string) => {
    if (text) onData(Buffer.from(text, "utf8"));
  };

  return {
    push(data: Buffer | string) {
      const text = ansi.push(typeof data === "string" ? data : decoder.decode(data, { stream: true }));
      emit(repeats.push(progress.push(text)));
    },
    flush() {
      const tail = decoder.decode();
      const ansiOut = ansi.push(tail) + ansi.flush();
      const progressOut = progress.push(ansiOut) + progress.flush();
      emit(repeats.push(progressOut) + repeats.flush());
    },
  };
}
