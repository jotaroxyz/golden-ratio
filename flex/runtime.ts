import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function gitBranch(cwd: string): string {
  let directory = resolve(cwd);
  for (;;) {
    const git = join(directory, ".git");
    let isDirectory: boolean;
    try {
      isDirectory = statSync(git).isDirectory();
    } catch {
      const parent = dirname(directory);
      if (parent === directory) return "";
      directory = parent;
      continue;
    }
    try {
      const pointer = isDirectory ? undefined : /^gitdir:\s*(.+)$/im.exec(readFileSync(git, "utf8"))?.[1];
      if (!isDirectory && !pointer) return "";
      const gitDir = pointer ? resolve(directory, pointer.trim()) : git;
      const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
      if (head.startsWith("ref: ")) return head.slice(5).replace(/^refs\/heads\//, "");
      return /^[a-f\d]+$/i.test(head) ? head.slice(0, 7) : "";
    } catch {
      return "";
    }
  }
}
