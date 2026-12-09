import { createHash, randomUUID } from "node:crypto";
import { readConfig, updateConfig } from "../config.ts";
import { migrateConfig, parseConfig as decodeConfig, PromptValidationError } from "./engine.js";
import type { PromptConfig, PromptDocument } from "./model.ts";

export class ConfigError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type StoredRevision = { id: string; at: string; name: string; config: PromptConfig };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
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
  if (!object(section) || !Array.isArray(section.history)) return [];
  return section.history.flatMap((entry) => {
    if (!object(entry) || typeof entry.id !== "string" || typeof entry.at !== "string" || typeof entry.name !== "string") return [];
    try { return [{ id: entry.id, at: entry.at, name: entry.name, config: parseConfig(entry.config) }]; }
    catch { return []; }
  });
}

function documentOf(config: PromptConfig, history: StoredRevision[]): PromptDocument {
  return { config, revision: revisionOf(config), history: history.map(({ id, at, name }) => ({ id, at, name })) };
}

export async function loadActiveConfig(): Promise<{ config: PromptConfig; revision: string }> {
  const section = (await readConfig())["system-prompt"] ?? {};
  const config = migrate(section);
  return { config, revision: revisionOf(config) };
}

export async function loadConfig(): Promise<PromptDocument> {
  const section = (await readConfig())["system-prompt"] ?? {};
  const config = migrate(section);
  return documentOf(config, historyOf(section));
}

export async function loadRevision(id: string): Promise<{ config: PromptConfig }> {
  const section = (await readConfig())["system-prompt"] ?? {};
  const entry = historyOf(section).find((item) => item.id === id);
  if (!entry) throw new ConfigError(404, "revision no longer available");
  return { config: entry.config };
}

export async function saveConfig(value: unknown): Promise<PromptDocument> {
  if (!object(value) || typeof value.revision !== "string") return fail("expected configuration and its saved revision");
  const config = parseConfig(value.config);
  let result!: PromptDocument;
  await updateConfig("system-prompt", (section) => {
    const previous = migrate(section);
    if (value.revision !== revisionOf(previous)) throw new ConfigError(409, "configuration changed in another editor; reload saved settings or keep your draft before applying");
    let history = historyOf(section);
    if (revisionOf(config) !== revisionOf(previous)) {
      const name = previous.profiles.find((profile) => profile.id === previous.active)!.name;
      history.unshift({ id: randomUUID(), at: new Date().toISOString(), name: previous.enabled ? name : `${name} · Pi default`, config: previous });
      let bytes = 0;
      history = history.slice(0, 20).filter((entry, index) => {
        bytes += Buffer.byteLength(JSON.stringify(entry));
        return index === 0 || bytes <= 4 * 1024 * 1024;
      });
    }
    result = documentOf(config, history);
    return { ...config, prompt: undefined, history };
  });
  return result;
}
