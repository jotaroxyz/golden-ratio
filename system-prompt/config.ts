import { createHash, randomUUID } from "node:crypto";
import { defineConfigSection, readSection, updateSection, type ConfigSection } from "../config.ts";
import { isRecord } from "../util.ts";
import { migrateConfig, parseConfig as decodeConfig, PromptValidationError } from "./engine.js";
import type { PromptConfig, PromptDocument } from "./model.ts";

export class ConfigError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type StoredRevision = { id: string; at: string; name: string; config: PromptConfig };
export type SystemPromptSection = { config: PromptConfig; history: StoredRevision[] };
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

function parseSection(section: unknown): SystemPromptSection {
  const value = section ?? {};
  return { config: migrate(value), history: historyOf(value) };
}

export const systemPromptConfigSchema: ConfigSection<SystemPromptSection> = {
  parse: parseSection,
  serialize: ({ config, history }) => ({ ...config, history }),
};
defineConfigSection("system-prompt", systemPromptConfigSchema);

export async function loadActiveConfig(): Promise<{ config: PromptConfig; revision: string }> {
  const { config } = await readSection("system-prompt");
  return { config, revision: revisionOf(config) };
}

export async function loadConfig(): Promise<PromptDocument> {
  const { config, history } = await readSection("system-prompt");
  return documentOf(config, history);
}

export async function loadRevision(id: string): Promise<{ config: PromptConfig }> {
  const { history } = await readSection("system-prompt");
  const entry = history.find((item) => item.id === id);
  if (!entry) throw new ConfigError(404, "revision no longer available");
  return { config: entry.config };
}

export async function saveConfig(value: unknown): Promise<PromptDocument> {
  if (!isRecord(value) || typeof value.revision !== "string") return fail("expected configuration and its saved revision");
  const config = parseConfig(value.config);
  let result!: PromptDocument;
  await updateSection("system-prompt", (section) => {
    const previous = section.config;
    const previousRevision = revisionOf(previous);
    const revision = revisionOf(config);
    if (value.revision !== previousRevision) throw new ConfigError(409, "configuration changed in another editor; reload saved settings or keep your draft before applying");
    let history = section.history;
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
    }
    result = documentOf(config, history, revision);
    return { config, history };
  });
  return result;
}
