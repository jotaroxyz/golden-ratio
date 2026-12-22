import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { configPath, dataDir } from "./paths.ts";
import { readTextFile, readTextFileSync, withFileLock, withPathMutationQueue, writeJsonFile } from "./storage.ts";
import type { AgentsConfig } from "./agents/index.ts";
import type { FlexConfig } from "./flex/config.ts";
import type { PiutifyConfig } from "./piutify/index.ts";
import type { QolConfig } from "./qol/config.ts";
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

export function defineConfigSection<K extends ConfigSectionKey>(key: K, section: ConfigSection<ConfigSectionMap[K]>): void {
  sections.set(key, section);
}

function schemaFor<K extends ConfigSectionKey>(key: K): ConfigSection<ConfigSectionMap[K]> {
  const section = sections.get(key);
  if (!section) throw new Error(`config section schema is not registered: ${key}`);
  return section as ConfigSection<ConfigSectionMap[K]>;
}

function parseConfigText(text: string | undefined, path: string): Config {
  if (text === undefined) return {};
  try {
    const config: unknown = JSON.parse(text);
    if (isRecord(config)) return config;
  } catch (error) {
    throw new Error(`invalid config: ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  throw new Error(`invalid config: ${path}`);
}

export async function readConfig(): Promise<Config> {
  const path = configPath();
  return parseConfigText(await readTextFile(path), path);
}

export async function readSection<K extends ConfigSectionKey>(key: K): Promise<ConfigSectionMap[K]> {
  return schemaFor(key).parse((await readConfig())[key]);
}

interface SnapshotCache {
  readonly path: string;
  readonly signature: string | undefined;
  readonly stamp: string;
  readonly config: Config;
  readonly parsed: Map<ConfigSectionKey, { readonly schema: unknown; readonly value: unknown }>;
}

let cache: SnapshotCache | undefined;

function fileSignature(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function parsedSection<K extends ConfigSectionKey>(
  snapshot: SnapshotCache,
  key: K,
  schema: ConfigSection<ConfigSectionMap[K]>,
): ConfigSectionMap[K] {
  const cached = snapshot.parsed.get(key);
  if (cached?.schema === schema) return cached.value as ConfigSectionMap[K];
  const value = schema.parse(snapshot.config[key]);
  snapshot.parsed.set(key, { schema, value });
  return value;
}

/**
 * Read a section and the content stamp of one document snapshot; the parsed document, its hash, and parsed sections
 * cache by stat signature so unchanged configs cost one stat instead of read/parse/hash per poll.
 */
export function readSectionSnapshotSync<K extends ConfigSectionKey>(key: K) {
  const path = configPath();
  const schema = schemaFor(key);
  const signature = fileSignature(path);
  if (cache && cache.path === path && cache.signature === signature) {
    return { value: parsedSection(cache, key, schema), stamp: cache.stamp };
  }
  if (signature === undefined) {
    const snapshot: SnapshotCache = { path, signature, stamp: "", config: {}, parsed: new Map() };
    cache = snapshot;
    return { value: parsedSection(snapshot, key, schema), stamp: "" };
  }
  const text = readTextFileSync(path);
  if (text === undefined) return { value: schema.parse(undefined), stamp: "" };
  const snapshot: SnapshotCache = {
    path,
    signature,
    stamp: createHash("sha256").update(text).digest("hex"),
    config: parseConfigText(text, path),
    parsed: new Map(),
  };
  cache = snapshot;
  return { value: parsedSection(snapshot, key, schema), stamp: snapshot.stamp };
}

/** Run a cross-process config transaction: the callback mutates the raw document and its result is returned after the atomic write; a throw leaves config.json untouched. */
export async function withConfigTransaction<T>(run: (config: Record<string, unknown>) => Promise<T> | T): Promise<T> {
  const path = configPath();
  return await withPathMutationQueue(path, () =>
    withFileLock(`${path}.lock`, async () => {
      const config = await readConfig();
      const result = await run(config);
      await writeJsonFile(path, config, 2);
      cache = undefined;
      return result;
    }));
}

type ConfigPatch = Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>);

/** Object patches merge into the section; a function patch returns the complete replacement section. */
export async function updateConfig(section: string, patch: ConfigPatch): Promise<void> {
  await withConfigTransaction(async (config) => {
    const stored = config[section];
    const current = isRecord(stored) ? stored : {};
    config[section] = typeof patch === "function" ? await patch(current) : { ...current, ...patch };
  });
}

type SectionUpdate<K extends ConfigSectionKey> = Partial<ConfigSectionMap[K]>
  | ((current: ConfigSectionMap[K]) => ConfigSectionMap[K] | Promise<ConfigSectionMap[K]>);

/** Typed update through the section schema: parse stored, apply the patch in typed form, then serialize, re-parse, and persist the canonical result. */
export async function updateSection<K extends ConfigSectionKey>(key: K, update: SectionUpdate<K>): Promise<ConfigSectionMap[K]> {
  const section = schemaFor(key);
  let result!: ConfigSectionMap[K];
  await withConfigTransaction(async (config) => {
    const current = section.parse(config[key]);
    const next = typeof update === "function" ? await update(current) : { ...current, ...update };
    const serialized = section.serialize(next);
    const parsed = section.parse(serialized);
    config[key] = isDeepStrictEqual(parsed, next) ? serialized : section.serialize(parsed);
    result = parsed;
  });
  return result;
}
