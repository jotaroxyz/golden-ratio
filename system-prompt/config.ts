import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  configPath, defineConfigSection, readConfig, readSectionSnapshotSync, withConfigTransaction, type ConfigSection,
} from "../config.ts";
import { atomicWriteFile } from "../fs.ts";
import { systemPromptHistoryPath } from "../paths.ts";
import { readTextFile, writeJsonFile } from "../storage.ts";
import { HttpError } from "../web.ts";
import { isRecord } from "../util.ts";
import { migrateConfig, parseConfig as decodeConfig, PromptValidationError } from "./engine.js";
import type { PromptConfig, PromptDocument } from "./model.ts";

export class ConfigError extends HttpError {}

export type StoredRevision = { id: string; at: string; name: string; config: PromptConfig };
export type SystemPromptSection = { config: PromptConfig };

const HISTORY_KEY = "system-prompt-history";
const HISTORY_LIMIT = 20;
const HISTORY_BUDGET = 4 * 1024 * 1024;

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

const documentOf = (config: PromptConfig, history: StoredRevision[], revision = revisionOf(config)): PromptDocument => ({ config, revision,
  history: history.map(({ id, at, name }) => ({ id, at, name })) });

const storedPromptConfig = (section: unknown): unknown =>
  isRecord(section) && Object.hasOwn(section, "config") ? section.config : section ?? {};

export const systemPromptConfigSchema: ConfigSection<SystemPromptSection> = {
  parse: (section) => ({ config: migrate(storedPromptConfig(section)) }),
  serialize: ({ config }) => ({ ...config }),
};
defineConfigSection("system-prompt", systemPromptConfigSchema);

const storedDocumentHistory = (document: Record<string, unknown>): StoredRevision[] | undefined => {
  if (!Object.hasOwn(document, HISTORY_KEY)) return undefined;
  const value = document[HISTORY_KEY];
  if (!isRecord(value) || !Array.isArray(value.history)) throw new ConfigError(500, "stored prompt history is corrupt");
  return trimHistory(historyOf(value));
};

type LegacyHistory = { kind: "missing" } | { kind: "valid"; history: StoredRevision[] } | { kind: "corrupt"; text: string };

async function readLegacyHistory(): Promise<LegacyHistory> {
  const text = await readTextFile(systemPromptHistoryPath());
  if (text === undefined) return { kind: "missing" };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !Array.isArray(parsed.history)) return { kind: "corrupt", text };
    return { kind: "valid", history: trimHistory(historyOf(parsed)) };
  } catch {
    return { kind: "corrupt", text };
  }
}

async function preserveCorruptHistory(text: string): Promise<void> {
  const backup = `${systemPromptHistoryPath()}.corrupt`;
  if (await readTextFile(backup) === undefined) await atomicWriteFile(backup, text);
}

/** Resolve history from the atomic document first, then the legacy sidecar and embedded section. */
async function resolveHistory(document: Record<string, unknown>): Promise<{ history: StoredRevision[]; embedded: boolean }> {
  const stored = storedDocumentHistory(document);
  if (stored !== undefined) return { history: stored, embedded: false };
  const sidecar = await readLegacyHistory();
  if (sidecar.kind === "corrupt") await preserveCorruptHistory(sidecar.text);
  if (sidecar.kind === "valid") return { history: sidecar.history, embedded: false };
  const section = document["system-prompt"];
  const embedded = isRecord(section) && Object.hasOwn(section, "history");
  return { history: embedded ? trimHistory(historyOf(section)) : [], embedded };
}

const withRevision = (config: PromptConfig, revision = revisionOf(config)) => ({ config, revision });

let documentCache: {
  path: string;
  signature: string;
  config: PromptConfig;
  revision: string;
  history: StoredRevision[];
} | undefined;

async function snapshotSignature(path: string): Promise<string> {
  const fileSignature = async (target: string): Promise<string | undefined> => stat(target, { bigint: true }).then(
    (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
  const [config, history] = await Promise.all([fileSignature(path), fileSignature(systemPromptHistoryPath())]);
  return `${config ?? ""}|${history ?? ""}`;
}

async function loadDocument(): Promise<{ config: PromptConfig; revision: string; history: StoredRevision[] }> {
  const path = configPath();
  const signature = await snapshotSignature(path);
  const cached = documentCache;
  if (cached && cached.path === path && cached.signature === signature) return cached;
  const document = await readConfig();
  const config = systemPromptConfigSchema.parse(document["system-prompt"]).config;
  const { history } = await resolveHistory(document);
  const next = { path, signature, config, revision: revisionOf(config), history };
  if (await snapshotSignature(path) === signature) documentCache = next;
  return next;
}

export const loadActiveConfig = async (): Promise<{ config: PromptConfig; revision: string }> => {
  const { config, revision } = await loadDocument();
  return withRevision(structuredClone(config), revision);
};

const syncSignature = (path: string): string | undefined => {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
};

let activeSyncCache: { path: string; signature: string | undefined; stamp: string; config: PromptConfig; revision: string } | undefined;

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

export async function loadConfig(): Promise<PromptDocument> {
  const { config, revision, history } = await loadDocument();
  return documentOf(structuredClone(config), history, revision);
}

export async function loadRevision(id: string): Promise<{ config: PromptConfig }> {
  const { history } = await loadDocument();
  const entry = history.find((item) => item.id === id);
  if (!entry) throw new ConfigError(404, "revision no longer available");
  return { config: structuredClone(entry.config) };
}

export async function saveConfig(value: unknown): Promise<PromptDocument> {
  if (!isRecord(value) || typeof value.revision !== "string") return fail("expected configuration and its saved revision");
  const config = parseConfig(value.config);
  const saved = await withConfigTransaction(async (document) => {
    const previous = systemPromptConfigSchema.parse(document["system-prompt"]).config;
    const previousRevision = revisionOf(previous);
    const revision = revisionOf(config);
    if (value.revision !== previousRevision) throw new ConfigError(409, "configuration changed in another editor; reload saved settings or keep your draft before applying");
    const current = await resolveHistory(document);
    let history = current.history;
    if (revision !== previousRevision) {
      const name = previous.profiles.find((profile) => profile.id === previous.active)!.name;
      const entry = { id: randomUUID(), at: new Date().toISOString(), name: previous.enabled ? name : `${name} · Pi default`, config: previous };
      history = trimHistory([entry, ...history]);
    }
    const persistHistory = history.length > 0 || Object.hasOwn(document, HISTORY_KEY) || current.embedded;
    if (persistHistory) document[HISTORY_KEY] = { history };
    else delete document[HISTORY_KEY];
    document["system-prompt"] = systemPromptConfigSchema.serialize({ config });
    return { document: documentOf(config, history, revision), history, persistHistory };
  });
  documentCache = undefined;
  if (saved.persistHistory) {
    // The sidecar is a compatibility mirror only; the committed config document is authoritative.
    await writeJsonFile(systemPromptHistoryPath(), { history: saved.history }).catch(() => undefined);
  }
  return saved.document;
}
