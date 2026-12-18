// Fold consecutive identical non-blank output lines into one `[Nx] ` line. Blank lines pass
// through unchanged and break a run.

export interface RepeatFolder {
  push(text: string): string;
  flush(): string;
}

interface HeldLine {
  readonly text: string;
  count: number;
  terminated: boolean;
}

export function createRepeatFolder(): RepeatFolder {
  let current = "";
  let open = false;
  let held: HeldLine | undefined;

  const emitHeld = (out: string[]) => {
    if (!held) return;
    const prefix = held.count > 1 ? `[${held.count}x] ` : "";
    out.push(prefix + held.text + (held.terminated ? "\n" : ""));
    held = undefined;
  };
  const completeLine = (out: string[], line: string, terminated: boolean) => {
    if (line.trim() === "") {
      emitHeld(out);
      out.push(terminated ? `${line}\n` : line);
      return;
    }
    if (held?.text === line) {
      held.count++;
      held.terminated = terminated;
      return;
    }
    emitHeld(out);
    held = { text: line, count: 1, terminated };
  };

  return {
    push(text: string): string {
      const out: string[] = [];
      let index = 0;
      while (index < text.length) {
        const newline = text.indexOf("\n", index);
        if (newline === -1) {
          current += text.slice(index);
          open = true;
          break;
        }
        current += text.slice(index, newline);
        completeLine(out, current, true);
        current = "";
        open = false;
        index = newline + 1;
      }
      return out.join("");
    },
    flush(): string {
      const out: string[] = [];
      if (open) {
        completeLine(out, current, false);
        current = "";
        open = false;
      }
      emitHeld(out);
      return out.join("");
    },
  };
}
