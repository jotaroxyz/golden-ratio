import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { configPath, dataDir } from "./paths.ts";
import { readTextFile, readTextFileSync, withFileLock, withPathMutationQueue, writeJsonFile } from "./storage.ts";
import type { AgentsConfig } from "./agents/index.ts";
import type { FlexConfig } from "./flex/config.ts";
import type { PiutifyConfig } from "./piutify/index.ts";
import type { QolConfig } from "./qol/index.ts";
import type { SystemPromptSection } from "./system-prompt/config.ts";
import { isRecord } from "./util.ts";

export { configPath, dataDir };

type Config = Record<string, unknown>;

export interface ConfigSectionMap {
  agents: AgentsConfig;
  piutify: PiutifyConfig;
  qol: QolConfig;
  flex: FlexConfig;
  "system-prompt": SystemPromptSection;
}

export type ConfigSectionKey = keyof ConfigSectionMap;

/** One owned slice of config.json: parse stored JSON into a typed value, and encode a typed value back. */
export interface ConfigSection<T> {
  parse(value: unknown): T;
  serialize(value: T): Record<string, unknown>;
}

const sections = new Map<ConfigSectionKey, ConfigSection<unknown>>();

export function defineConfigSection<K extends ConfigSectionKey>(
  key: K,
  section: ConfigSection<ConfigSectionMap[K]>,
): void {
  sections.set(key, section);
}

function schemaFor<K extends ConfigSectionKey>(key: K): ConfigSection<ConfigSectionMap[K]> {
  const section = sections.get(key);
  if (!section) throw new Error(`config section schema is not registered: ${key}`);
  return section as ConfigSection<ConfigSectionMap[K]>;
}

function parseConfigText(text: string | undefined, path: string): Config {
  if (text === undefined) return {};
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid config: ${path}: ${reason}`, { cause: error });
  }
  if (!isRecord(config)) throw new Error(`invalid config: ${path}`);
  return config;
}

export async function readConfig(): Promise<Config> {
  const path = configPath();
  return parseConfigText(await readTextFile(path), path);
}

export async function readSection<K extends ConfigSectionKey>(key: K): Promise<ConfigSectionMap[K]> {
  return schemaFor(key).parse((await readConfig())[key]);
}

interface CachedDocument {
  readonly path: string;
  readonly signature: string;
  readonly stamp: string;
  readonly config: Config;
}

let documentCache: CachedDocument | undefined;

function fileSignature(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read a section and the content stamp of the same document snapshot. The parsed document and its
 * hash are cached by file stat signature so unchanged configs cost one stat instead of a full
 * read/parse/hash per poll.
 */
export function readSectionSnapshotSync<K extends ConfigSectionKey>(
  key: K,
): { value: ConfigSectionMap[K]; stamp: string } {
  const path = configPath();
  const signature = fileSignature(path);
  let cached = documentCache;
  if (cached?.path !== path || signature === undefined || cached.signature !== signature) {
    const text = readTextFileSync(path);
    if (text === undefined) return { value: schemaFor(key).parse(undefined), stamp: "" };
    const config = parseConfigText(text, path);
    const stamp = createHash("sha256").update(text).digest("hex");
    if (signature !== undefined) {
      cached = { path, signature, stamp, config };
      documentCache = cached;
    }
    return { value: schemaFor(key).parse(config[key]), stamp };
  }
  return { value: schemaFor(key).parse(cached.config[key]), stamp: cached.stamp };
}

/**
 * Run a cross-process config transaction. The callback mutates the raw document and its result is
 * returned after the document is atomically written; a thrown error leaves config.json untouched.
 */
export async function withConfigTransaction<T>(run: (config: Record<string, unknown>) => Promise<T> | T): Promise<T> {
  return await withPathMutationQueue(configPath(), () => withFileLock(`${configPath()}.lock`, async () => {
    const config = await readConfig();
    const result = await run(config);
    await writeJsonFile(configPath(), config, 2);
    documentCache = undefined;
    return result;
  }));
}

/** Object patches merge into the section; a function patch returns the complete replacement section. */
export async function updateConfig(
  section: string,
  patch: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>),
): Promise<void> {
  await withConfigTransaction(async (config) => {
    const stored = config[section];
    const current = isRecord(stored) ? stored : {};
    config[section] = typeof patch === "function" ? await patch(current) : { ...current, ...patch };
  });
}

/**
 * Typed update through the section's schema. Object patches merge into the stored section and are
 * validated by parsing the result; function patches replace the section and serialize the new value.
 */
export async function updateSection<K extends ConfigSectionKey>(
  key: K,
  update: Partial<ConfigSectionMap[K]> | ((current: ConfigSectionMap[K]) => ConfigSectionMap[K] | Promise<ConfigSectionMap[K]>),
): Promise<ConfigSectionMap[K]> {
  const section = schemaFor(key);
  let result!: ConfigSectionMap[K];
  await updateConfig(key, async (stored) => {
    if (typeof update === "function") {
      result = await update(section.parse(stored));
      return section.serialize(result);
    }
    const merged: Record<string, unknown> = Object.assign({}, stored, update);
    result = section.parse(merged);
    return merged;
  });
  return result;
}
