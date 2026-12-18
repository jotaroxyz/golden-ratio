import { open, readFile, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { atomicWriteFile } from "./fs.ts";
import { isRecord } from "./util.ts";

export const dataDir = () => join(getAgentDir(), "golden-ratio");
export const configPath = () => join(dataDir(), "config.json");

type Config = Record<string, unknown>;

export async function readConfig(): Promise<Config> {
  let text: string;
  try {
    text = await readFile(configPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config: unknown = JSON.parse(text);
  if (!isRecord(config)) throw new Error(`invalid config: ${configPath()}`);
  return config;
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Serialize read-merge-write across processes. `withFileMutationQueue` only covers this process;
 * five subsystems write this file and an unsynchronized writer silently reverts another's section.
 */
async function withConfigLock<T>(run: () => Promise<T>): Promise<T> {
  await mkdir(dataDir(), { recursive: true });
  const lock = `${configPath()}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lock, "wx", 0o600);
      try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try { stale = Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS; } catch {}
      if (stale) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`, { cause: error });
      await sleep(5 + Math.random() * 15);
    }
  }
  try {
    return await run();
  } finally {
    await rm(lock, { force: true });
  }
}

/** Object patches merge into the section; a function patch returns the complete replacement section. */
export async function updateConfig(
  section: string,
  patch: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown>),
): Promise<void> {
  await withFileMutationQueue(configPath(), async () => {
    await withConfigLock(async () => {
      const config = await readConfig();
      const stored = config[section];
      const current = isRecord(stored) ? stored : {};
      config[section] = typeof patch === "function" ? patch(current) : { ...current, ...patch };
      await atomicWriteFile(configPath(), `${JSON.stringify(config, null, 2)}\n`);
    });
  });
}
