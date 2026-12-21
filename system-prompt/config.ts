import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  configPath, defineConfigSection, readConfig, readSection, readSectionSnapshotSync, withConfigTransaction, type ConfigSection,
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
const rethrow = (error: unknown): never => { throw error; };
const validated = (read: (value: unknown) => PromptConfig, value: unknown): PromptConfig => {
  try {
    return read(value);
  } catch (error) {
    return error instanceof PromptValidationError ? fail(error.message) : rethrow(error);
  }
};

export const parseConfig = (value: unknown): PromptConfig => validated(decodeConfig, value);
const migrate = (value: unknown): PromptConfig => validated(migrateConfig, value);

const revisionOf = (config: PromptConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

const historyOf = (section: unknown): StoredRevision[] =>
  !isRecord(section) || !Array.isArray(section.history) ? [] : section.history.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.at !== "string" || typeof entry.name !== "string") return [];
    try {
      return [{ id: entry.id, at: entry.at, name: entry.name, config: parseConfig(entry.config) }];
    } catch {
      return [];
    }
  });

const documentOf = (config: PromptConfig, history: StoredRevision[], revision = revisionOf(config)): PromptDocument => ({ config, revision,
  history: history.map(({ id, at, name }) => ({ id, at, name })) });

const storedPromptConfig = (section: unknown): unknown =>
  isRecord(section) && Object.hasOwn(section, "config") ? section.config : section ?? {};

export const systemPromptConfigSchema: ConfigSection<SystemPromptSection> = {
  parse: (section) => ({ config: migrate(storedPromptConfig(section)) }),
  serialize: ({ config }) => ({ ...config }),
};
defineConfigSection("system-prompt", systemPromptConfigSchema);

const historySignature = (path: string): Promise<string | undefined> => stat(path, { bigint: true }).then(
  (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));

let historyCache: { path: string; signature: string; history: StoredRevision[] } | undefined;

/** Revision snapshots live in their own file so active config reads never parse or hash them. */
async function readStoredHistory(): Promise<StoredRevision[] | undefined> {
  const path = systemPromptHistoryPath();
  const signature = await historySignature(path);
  if (historyCache?.path === path && historyCache.signature === signature) return historyCache.history;
  if (signature === undefined) return void (historyCache = undefined);
  const text = await readTextFile(path);
  if (text === undefined) return void (historyCache = undefined);
  let history: StoredRevision[];
  try {
    history = historyOf(JSON.parse(text) as unknown);
  } catch {
    history = [];
  }
  if (await historySignature(path) === signature) historyCache = { path, signature, history };
  return history;
}

const HISTORY_LIMIT = 20;
const HISTORY_BUDGET = 4 * 1024 * 1024;
const trimHistory = (history: StoredRevision[]): StoredRevision[] => {
  const retained: StoredRevision[] = [];
  let bytes = 0;
  for (const entry of history.slice(0, HISTORY_LIMIT)) {
    bytes += Buffer.byteLength(JSON.stringify(entry));
    if (retained.length > 0 && bytes > HISTORY_BUDGET) break;
    retained.push(entry);
  }
  return retained;
};

async function writeStoredHistory(history: StoredRevision[]): Promise<void> {
  const path = systemPromptHistoryPath();
  await writeJsonFile(path, { history });
  const signature = await historySignature(path);
  historyCache = signature === undefined ? undefined : { path, signature, history };
}

/** Read revision history, falling back to the legacy embedded section on first migration. */
const loadHistory = async (): Promise<StoredRevision[]> => (await readStoredHistory()) ?? trimHistory(historyOf((await readConfig())["system-prompt"]));
const withRevision = (config: PromptConfig) => ({ config, revision: revisionOf(config) });
export const loadActiveConfig = async (): Promise<{ config: PromptConfig; revision: string }> => withRevision((await readSection("system-prompt")).config);

let activeSyncCache: { path: string; signature: string | undefined; stamp: string; config: PromptConfig; revision: string } | undefined;

const syncSignature = (path: string): string | undefined => {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
};

export const loadActiveConfigSync = (): { config: PromptConfig; revision: string } => {
  const path = configPath();
  const signature = syncSignature(path);
  const cached = activeSyncCache;
  if (cached && cached.path === path && cached.signature === signature) return { config: cached.config, revision: cached.revision };
  const snapshot = readSectionSnapshotSync("system-prompt");
  const reused = cached && cached.path === path && cached.stamp === snapshot.stamp ? cached : undefined;
  const config = reused?.config ?? snapshot.value.config;
  const revision = reused?.revision ?? revisionOf(config);
  activeSyncCache = { path, signature, stamp: snapshot.stamp, config, revision };
  return { config, revision };
};

const migrateEmbeddedHistory = (): Promise<{ config: PromptConfig; history: StoredRevision[] }> => withConfigTransaction(async (document) => {
  const section = document["system-prompt"];
  const config = systemPromptConfigSchema.parse(section).config;
  if (!isRecord(section) || !Object.hasOwn(section, "history")) return { config, history: (await readStoredHistory()) ?? historyOf(section) };
  const history = trimHistory(historyOf(section));
  await writeStoredHistory(history);
  const rest: Record<string, unknown> = { ...section };
  delete rest.history;
  document["system-prompt"] = rest;
  return { config, history };
});

export async function loadConfig(): Promise<PromptDocument> {
  const section = (await readConfig())["system-prompt"];
  const config = systemPromptConfigSchema.parse(section).config;
  const stored = await readStoredHistory();
  if (stored !== undefined) return documentOf(config, stored);
  const history = trimHistory(historyOf(section));
  if (!isRecord(section) || !Object.hasOwn(section, "history")) return documentOf(config, history);
  // A read-only or contended config still opens from the embedded history.
  return migrateEmbeddedHistory().then((migrated) => documentOf(migrated.config, migrated.history), () => documentOf(config, history));
}

export async function loadRevision(id: string): Promise<{ config: PromptConfig }> {
  const entry = (await loadHistory()).find((item) => item.id === id);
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
      const entry = { id: randomUUID(), at: new Date().toISOString(), name: previous.enabled ? name : `${name} · Pi default`, config: previous };
      history = trimHistory([entry, ...history]);
      historyChanged = true;
    }
    if (historyChanged) await writeStoredHistory(history);
    document["system-prompt"] = systemPromptConfigSchema.serialize({ config });
    return documentOf(config, history, revision);
  });
}
