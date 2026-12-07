import { readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";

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
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`invalid config: ${configPath()}`);
  }
  return config as Config;
}

export async function updateConfig(
  section: string,
  patch: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown>),
): Promise<void> {
  await withFileMutationQueue(configPath(), async () => {
    const config = await readConfig();
    const stored = config[section];
    const current = stored !== null && typeof stored === "object" && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
    config[section] = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
    await mkdir(dataDir(), { recursive: true });
    const temporary = `${configPath()}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, configPath());
    } finally {
      await rm(temporary, { force: true });
    }
  });
}
