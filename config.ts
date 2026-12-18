import { createHash } from "node:crypto";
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

type RegisteredSection = {
  parse(value: unknown): unknown;
  serialize(value: unknown): Record<string, unknown>;
};

const sections = new Map<ConfigSectionKey, RegisteredSection>();

export function defineConfigSection<K extends ConfigSectionKey>(
  key: K,
  section: ConfigSection<ConfigSectionMap[K]>,
): void {
  sections.set(key, {
    parse: (value) => section.parse(value),
    serialize: (value) => section.serialize(value as ConfigSectionMap[K]),
  });
}

function schemaFor<K extends ConfigSectionKey>(key: K): ConfigSection<ConfigSectionMap[K]> {
  const section = sections.get(key);
  if (!section) throw new Error(`config section schema is not registered: ${key}`);
  return {
    parse: (value) => section.parse(value) as ConfigSectionMap[K],
    serialize: (value) => section.serialize(value),
  };
}

function parseConfigText(text: string | undefined): Config {
  if (text === undefined) return {};
  const config: unknown = JSON.parse(text);
  if (!isRecord(config)) throw new Error(`invalid config: ${configPath()}`);
  return config;
}

export async function readConfig(): Promise<Config> {
  return parseConfigText(await readTextFile(configPath()));
}

export async function readSection<K extends ConfigSectionKey>(key: K): Promise<ConfigSectionMap[K]> {
  return schemaFor(key).parse((await readConfig())[key]);
}

/** Read a section and the content stamp of the same document snapshot. */
export function readSectionSnapshotSync<K extends ConfigSectionKey>(
  key: K,
): { value: ConfigSectionMap[K]; stamp: string } {
  const text = readTextFileSync(configPath());
  if (text === undefined) return { value: schemaFor(key).parse(undefined), stamp: "" };
  const config = parseConfigText(text);
  return {
    value: schemaFor(key).parse(config[key]),
    stamp: createHash("sha256").update(text).digest("hex"),
  };
}

/** Object patches merge into the section; a function patch returns the complete replacement section. */
export async function updateConfig(
  section: string,
  patch: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown>),
): Promise<void> {
  await withPathMutationQueue(configPath(), async () => {
    await withFileLock(`${configPath()}.lock`, async () => {
      const config = await readConfig();
      const stored = config[section];
      const current = isRecord(stored) ? stored : {};
      config[section] = typeof patch === "function" ? patch(current) : { ...current, ...patch };
      await writeJsonFile(configPath(), config, 2);
    });
  });
}

/**
 * Typed update through the section's schema. Object patches merge into the stored section and are
 * validated by parsing the result; function patches replace the section and serialize the new value.
 */
export async function updateSection<K extends ConfigSectionKey>(
  key: K,
  update: Partial<ConfigSectionMap[K]> | ((current: ConfigSectionMap[K]) => ConfigSectionMap[K]),
): Promise<ConfigSectionMap[K]> {
  const section = schemaFor(key);
  let result!: ConfigSectionMap[K];
  await updateConfig(key, (stored) => {
    if (typeof update === "function") {
      const next = update(section.parse(stored));
      result = next;
      return section.serialize(next);
    }
    const merged: Record<string, unknown> = Object.assign({}, stored, update);
    result = section.parse(merged);
    return merged;
  });
  return result;
}
