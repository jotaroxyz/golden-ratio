import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface GitLocation {
  readonly headPath: string;
}

const locations = new Map<string, GitLocation>();

function locate(start: string): GitLocation | undefined {
  let directory = start;
  for (;;) {
    const git = join(directory, ".git");
    let isDirectory: boolean;
    try {
      isDirectory = statSync(git).isDirectory();
    } catch {
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
      continue;
    }
    try {
      if (!isDirectory) {
        const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(git, "utf8"))?.[1];
        if (!pointer) return undefined;
        return { headPath: join(resolve(directory, pointer.trim()), "HEAD") };
      }
      return { headPath: join(git, "HEAD") };
    } catch {
      return undefined;
    }
  }
}

function readBranch(location: GitLocation): string | undefined {
  try {
    const head = readFileSync(location.headPath, "utf8").trim();
    if (head.startsWith("ref: ")) return head.slice(5).replace(/^refs\/heads\//, "");
    return /^[a-f\d]+$/i.test(head) ? head.slice(0, 7) : "";
  } catch {
    return undefined;
  }
}

export function gitBranch(cwd: string): string {
  const directory = resolve(cwd);
  let location = locations.get(directory);
  if (!location) {
    location = locate(directory);
    if (!location) return "";
    if (locations.size >= 64) locations.clear();
    locations.set(directory, location);
  }
  const branch = readBranch(location);
  if (branch !== undefined) return branch;
  // The cached location can disappear or move; re-discover once before reporting unavailable.
  const refreshed = locate(directory);
  if (refreshed && refreshed.headPath !== location.headPath) {
    locations.set(directory, refreshed);
    return readBranch(refreshed) ?? "";
  }
  locations.delete(directory);
  return "";
}
