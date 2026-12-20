import { createHash, randomUUID } from "node:crypto";
import {
  defineConfigSection, readConfig, readSection, readSectionSnapshotSync, withConfigTransaction, type ConfigSection,
} from "../config.ts";
import { systemPromptHistoryPath } from "../paths.ts";
import { readTextFile, writeJsonFile } from "../storage.ts";
import { HttpError } from "../web.ts";
import { isRecord } from "../util.ts";
import { migrateConfig, parseConfig as decodeConfig, PromptValidationError } from "./engine.js";
import type { PromptConfig, PromptDocument } from "./model.ts";

export class ConfigError extends HttpError {}

export type StoredRevision = { id: string; at: string; name: string; config: PromptConfig };
export type SystemPromptSection = { config: PromptConfig };
const fail = (message: string): never => { throw new ConfigError(400, message); };
function validated(read: (value: unknown) => PromptConfig, value: unknown): PromptConfig {
  try { return read(value); }
  catch (error) {
    if (error instanceof PromptValidationError) return fail(error.message);
    throw error;
  }
}

export const parseConfig = (value: unknown): PromptConfig => validated(decodeConfig, value);
const migrate = (value: unknown): PromptConfig => validated(migrateConfig, value);

const revisionOf = (config: PromptConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

function historyOf(section: unknown): StoredRevision[] {
  if (!isRecord(section) || !Array.isArray(section.history)) return [];
  return section.history.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.at !== "string" || typeof entry.name !== "string") return [];
    try { return [{ id: entry.id, at: entry.at, name: entry.name, config: parseConfig(entry.config) }]; }
    catch { return []; }
  });
}

function documentOf(config: PromptConfig, history: StoredRevision[], revision = revisionOf(config)): PromptDocument {
  return { config, revision, history: history.map(({ id, at, name }) => ({ id, at, name })) };
}

export const systemPromptConfigSchema: ConfigSection<SystemPromptSection> = {
  parse: (section) => ({ config: migrate(section ?? {}) }),
  serialize: ({ config }) => ({ ...config }),
};
defineConfigSection("system-prompt", systemPromptConfigSchema);

/** Revision snapshots live in their own file so active config reads never parse or hash them. */
async function readStoredHistory(): Promise<StoredRevision[] | undefined> {
  const text = await readTextFile(systemPromptHistoryPath());
  if (text === undefined) return undefined;
  try { return historyOf(JSON.parse(text) as unknown); }
  catch { return []; }
}

/** Read revision history, falling back to the legacy embedded section on first migration. */
async function loadHistory(): Promise<StoredRevision[]> {
  const stored = await readStoredHistory();
  if (stored !== undefined) return stored;
  return historyOf((await readConfig())["system-prompt"]);
}

export async function loadActiveConfig(): Promise<{ config: PromptConfig; revision: string }> {
  const { config } = await readSection("system-prompt");
  return { config, revision: revisionOf(config) };
}

export function loadActiveConfigSync(): { config: PromptConfig; revision: string } {
  const { config } = readSectionSnapshotSync("system-prompt").value;
  return { config, revision: revisionOf(config) };
}

export async function loadConfig(): Promise<PromptDocument> {
  const { config } = await readSection("system-prompt");
  return documentOf(config, await loadHistory());
}

export async function loadRevision(id: string): Promise<{ config: PromptConfig }> {
  const history = await loadHistory();
  const entry = history.find((item) => item.id === id);
  if (!entry) throw new ConfigError(404, "revision no longer available");
  return { config: entry.config };
}

export async function saveConfig(value: unknown): Promise<PromptDocument> {
  if (!isRecord(value) || typeof value.revision !== "string") return fail("expected configuration and its saved revision");
  const config = parseConfig(value.config);
  return await withConfigTransaction(async (document) => {
    const previous = systemPromptConfigSchema.parse(document["system-prompt"]).config;
    const previousRevision = revisionOf(previous);
    const revision = revisionOf(config);
    if (value.revision !== previousRevision) throw new ConfigError(409, "configuration changed in another editor; reload saved settings or keep your draft before applying");
    const storedHistory = await readStoredHistory();
    let history = storedHistory ?? historyOf(document["system-prompt"]);
    let historyChanged = storedHistory === undefined && history.length > 0;
    if (revision !== previousRevision) {
      const name = previous.profiles.find((profile) => profile.id === previous.active)!.name;
      history = [
        { id: randomUUID(), at: new Date().toISOString(), name: previous.enabled ? name : `${name} · Pi default`, config: previous },
        ...history,
      ];
      let bytes = 0;
      history = history.slice(0, 20).filter((entry, index) => {
        bytes += Buffer.byteLength(JSON.stringify(entry));
        return index === 0 || bytes <= 4 * 1024 * 1024;
      });
      historyChanged = true;
    }
    if (historyChanged) await writeJsonFile(systemPromptHistoryPath(), { history });
    document["system-prompt"] = systemPromptConfigSchema.serialize({ config });
    return documentOf(config, history, revision);
  });
}
