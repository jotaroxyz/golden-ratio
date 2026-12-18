import { open, readdir, stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import { projectKey } from "../paths.ts";
import { readJsonFile, writeJsonFile } from "../storage.ts";
import { isRecord } from "../util.ts";
import { hash, isProjectMetadata, type ProjectMetadata } from "./project-model.ts";

const entries = (path: string) => readdir(path, { withFileTypes: true }).catch(() => []);

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const cwd = (value: unknown): value is string => text(value) && (value.startsWith("/") || win32.isAbsolute(value));

async function historical(directory: string): Promise<ProjectMetadata | undefined> {
  let newest: { file: string; updatedAt: number } | undefined;
  for (const entry of await entries(directory)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const file = join(directory, entry.name);
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() && (!newest || info.mtimeMs > newest.updatedAt
      || (info.mtimeMs === newest.updatedAt && file > newest.file))) newest = { file, updatedAt: info.mtimeMs };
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
      if (isRecord(value) && value.type === "session" && text(value.id) && cwd(value.cwd)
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
  for (const entry of await entries(join(root, "projects"))) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const value = await readJsonFile(join(root, "projects", entry.name), isProjectMetadata);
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
  for (const [id, directory] of directories) {
    if (id === childrenRoot || id.startsWith(`${childrenRoot}/`)) continue;
    const metadata = await historical(directory);
    if (metadata && options.remember(metadata)) {
      await writeJsonFile(join(root, "projects", `${hash(projectKey(metadata.cwd))}.json`), metadata).catch(() => {});
    }
  }
}
