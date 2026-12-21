import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { projectKey } from "../paths.ts";
import { readCachedJsonFile, writeJsonFile } from "../storage.ts";
import { isRecord } from "../util.ts";
import { directoryPath, hash, isProjectMetadata, text, type ProjectMetadata } from "./project-model.ts";

const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function historical(directory: string): Promise<ProjectMetadata | undefined> {
  const files = (await entries(directory))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => join(directory, entry.name));
  const stats = await mapLimited(files, 16, async (file) => {
    const info = await stat(file).catch(() => undefined);
    return info?.isFile() ? { file, updatedAt: info.mtimeMs } : undefined;
  });
  let newest: { file: string; updatedAt: number } | undefined;
  for (const candidate of stats) {
    if (!candidate) continue;
    if (!newest || candidate.updatedAt > newest.updatedAt
      || (candidate.updatedAt === newest.updatedAt && candidate.file > newest.file)) newest = candidate;
  }
  if (!newest) return undefined;
  try {
    const handle = await open(newest.file, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = buffer.toString("utf8", 0, bytesRead);
      const end = header.indexOf("\n");
      if (end < 0 && bytesRead === buffer.length) return undefined;
      const value: unknown = JSON.parse(end < 0 ? header : header.slice(0, end));
      if (isRecord(value) && value.type === "session" && text(value.id) && directoryPath(value.cwd)
        && text(value.timestamp) && Number.isFinite(Date.parse(value.timestamp))) return { ...newest, cwd: value.cwd };
    } finally { await handle.close(); }
  } catch { /* incomplete or inaccessible history is optional. */ }
  return undefined;
}

export interface HistoryBootstrapOptions {
  root: string;
  historyRoot: string;
  childrenRoot: string;
  directories: Iterable<string>;
  remember: (metadata: ProjectMetadata) => boolean;
}

export async function bootstrapHistory(options: HistoryBootstrapOptions): Promise<void> {
  const { root, historyRoot, childrenRoot } = options;
  const stored = (await entries(join(root, "projects"))).filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  const metadata = await mapLimited(stored, 16, (entry) => readCachedJsonFile(join(root, "projects", entry.name), isProjectMetadata));
  for (const value of metadata) {
    if (value) options.remember({ cwd: value.cwd, file: value.file, updatedAt: value.updatedAt });
  }
  const directories = new Map<string, string>();
  for (const entry of await entries(historyRoot)) {
    if (entry.isDirectory()) {
      const directory = join(historyRoot, entry.name);
      directories.set(projectKey(directory), directory);
    }
  }
  for (const directory of options.directories) directories.set(projectKey(directory), directory);
  const discovered = [...directories].filter(([id]) => id !== childrenRoot && !id.startsWith(`${childrenRoot}/`));
  const found = await mapLimited(discovered, 8, async ([, directory]) => historical(directory));
  for (const value of found) {
    if (value && options.remember(value)) {
      await writeJsonFile(join(root, "projects", `${hash(projectKey(value.cwd))}.json`), value).catch(() => {});
    }
  }
}
