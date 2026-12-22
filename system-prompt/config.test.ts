import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { ConfigError, loadActiveConfig, loadConfig, loadRevision, saveConfig } from "./config.ts";
import type { PromptConfig, RevisionSummary } from "./model.ts";

let agentDir = "";
let restoreAgentDir: () => Promise<void> = async () => {};

beforeEach(async () => {
  const isolatedDir = await isolateAgentDir("gr-system-prompt-config-");
  agentDir = isolatedDir.root;
  restoreAgentDir = isolatedDir.restore;
});

afterEach(() => restoreAgentDir());

const storagePath = () => join(agentDir, "golden-ratio", "config.json");
const historyPath = () => join(agentDir, "golden-ratio", "system-prompt", "history.json");

async function seedConfig(value: Record<string, unknown>) {
  await mkdir(dirname(storagePath()), { recursive: true });
  await writeFile(storagePath(), JSON.stringify(value), "utf8");
}

async function storedConfig() {
  return JSON.parse(await readFile(storagePath(), "utf8")) as Record<string, unknown> & {
    "system-prompt": PromptConfig;
  };
}

async function storedHistory(): Promise<(RevisionSummary & { config: PromptConfig })[]> {
  try {
    const stored = JSON.parse(await readFile(historyPath(), "utf8")) as { history?: (RevisionSummary & { config: PromptConfig })[] };
    return stored.history ?? [];
  } catch {
    return [];
  }
}

function rawConfig(raw: string): PromptConfig {
  return {
    version: 2, enabled: true, active: "custom",
    profiles: [{
      id: "custom", name: "Custom", mode: "raw", raw, blocks: [],
      includeNew: true, interpolate: false, variables: {}, disabledTools: [],
    }],
  };
}

const hasStatus = (status: number) => (error: unknown) => {
  assert.ok(error instanceof ConfigError, "expected ConfigError");
  assert.equal(error.status, status);
  return true;
};

test("missing settings return a disabled live blocks profile and a stable document revision", async () => {
  const document = await loadConfig();
  assert.deepEqual(document.config, {
    version: 2, enabled: false, active: "custom",
    profiles: [{
      id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
      includeNew: true, interpolate: false, variables: {}, disabledTools: [],
    }],
  });
  assert.deepEqual(document.history, []);
  assert.equal(typeof document.revision, "string");
  assert.ok(document.revision.length > 0);
  assert.deepEqual(await loadConfig(), document);
});

test("active config matches the full document and ignores malformed history entries", async () => {
  const config = rawConfig("active prompt");
  const archived = { ...rawConfig("archived prompt"), enabled: false };
  await seedConfig({
    "system-prompt": {
      ...config,
      history: [
        { id: "kept", at: "2024-01-01T00:00:00.000Z", name: "Saved", config: archived },
        { id: "missing-name", at: "2024-01-01T00:00:00.000Z", config: archived },
        { id: "missing-at", name: "No timestamp", config: archived },
        { id: "bad-config", at: "2024-01-01T00:00:00.000Z", name: "Broken", config: { version: 3 } },
        null,
        "junk",
      ],
    },
  });
  const active = await loadActiveConfig();
  const document = await loadConfig();
  assert.deepEqual(active, { config: document.config, revision: document.revision });
  assert.deepEqual(active.config, config);
  assert.deepEqual(document.history, [{ id: "kept", at: "2024-01-01T00:00:00.000Z", name: "Saved" }]);
  assert.deepEqual(await loadRevision("kept"), { config: archived });
});

for (const enabled of [true, false]) {
  for (const { name, raw } of [
    { name: "literal template syntax", raw: "  {{cwd}} {{pi}} {{section:context}} ${cwd}\r\n</textarea> 界\t " },
    { name: "an empty prompt", raw: "" },
    { name: "whitespace only", raw: " \t\r\n\n " },
  ]) {
    test(`legacy migration preserves ${name} with enabled=${enabled}`, async () => {
      await seedConfig({ "system-prompt": { enabled, prompt: raw } });
      const document = await loadConfig();
      const expected = { ...rawConfig(raw), enabled };
      assert.deepEqual(document.config, expected);
      assert.deepEqual(document.history, []);

      const saved = await saveConfig({ config: document.config, revision: document.revision });
      assert.deepEqual(saved, document, "persisting migration alone must not archive an unchanged config");
      assert.deepEqual(await loadConfig(), saved);
      const section = (await storedConfig())["system-prompt"];
      assert.equal(section.version, 2);
      assert.equal(section.enabled, enabled);
      assert.equal(section.profiles[0]!.raw, raw);
      assert.equal(section.profiles[0]!.interpolate, false);
      assert.equal(Object.hasOwn(section, "prompt"), false);
    });
  }
}

test("invalid save envelopes and configuration schemas reject with 400 without changing storage", async () => {
  const valid = rawConfig("saved prompt");
  await seedConfig({ "system-prompt": valid });
  const document = await loadConfig();
  const before = await readFile(storagePath(), "utf8");
  const profile = valid.profiles[0]!;
  const block = { id: "notes", name: "Notes", source: null, enabled: true, text: "notes" };
  const withProfile = (patch: Record<string, unknown>) => ({ ...valid, profiles: [{ ...profile, ...patch }] });
  const withBlocks = (blocks: unknown) => withProfile({ blocks });

  const invalidEnvelopes: [string, unknown][] = [
    ["null request", null],
    ["array request", []],
    ["missing envelope", valid],
    ["missing config", { revision: document.revision }],
    ["missing revision", { config: valid }],
    ["nonstring revision", { config: valid, revision: 42 }],
  ];
  for (const [name, value] of invalidEnvelopes) {
    await assert.rejects(saveConfig(value), hasStatus(400), name);
  }

  const invalidConfigs: [string, unknown][] = [
    ["null config", null],
    ["array config", []],
    ["missing version", {}],
    ["unsupported version", { ...valid, version: 1 }],
    ["nonboolean enabled", { ...valid, enabled: "true" }],
    ["nonarray profiles", { ...valid, profiles: {} }],
    ["empty profiles", { ...valid, profiles: [] }],
    ["nonobject profile", { ...valid, profiles: [null] }],
    ["duplicate profile ids", { ...valid, profiles: [profile, { ...profile, name: "Duplicate" }] }],
    ["blank active profile", { ...valid, active: " \t" }],
    ["missing active profile", { ...valid, active: "missing" }],
    ["control profile name", { ...valid, profiles: [{ ...valid.profiles[0], name: "bad\tname" }] }],
    ["blank profile id", withProfile({ id: " " })],
    ["nonstring profile id", withProfile({ id: 1 })],
    ["blank profile name", withProfile({ name: "\n" })],
    ["control profile name", withProfile({ name: "bad\tname" })],
    ["unknown mode", withProfile({ mode: "literal" })],
    ["nonstring raw prompt", withProfile({ raw: null })],
    ["nonarray blocks", withBlocks({})],
    ["nonobject block", withBlocks([null])],
    ["blank block id", withBlocks([{ ...block, id: " " }])],
    ["blank block name", withBlocks([{ ...block, name: "" }])],
    ["control block name", withBlocks([{ ...block, name: "bad\nname" }])],
    ["missing block source", withBlocks([{ ...block, source: undefined }])],
    ["blank block source", withBlocks([{ ...block, source: " " }])],
    ["nonstring block source", withBlocks([{ ...block, source: 1 }])],
    ["null custom block text", withBlocks([{ ...block, text: null }])],
    ["nonstring native override", withBlocks([{ ...block, source: "context", text: 1 }])],
    ["nonboolean block enabled", withBlocks([{ ...block, enabled: "true" }])],
    ["duplicate block ids", withBlocks([block, { ...block, text: "other" }])],
    ["nonboolean includeNew", withProfile({ includeNew: 1 })],
    ["nonboolean interpolate", withProfile({ interpolate: "false" })],
    ["null variables", withProfile({ variables: null })],
    ["array variables", withProfile({ variables: [] })],
    ["nonstring variable value", withProfile({ variables: { cwd: 1 } })],
    ["invalid variable name", withProfile({ variables: { "with space": "value" } })],
    ["nonarray disabled tools", withProfile({ disabledTools: "bash" })],
    ["null disabled tools", withProfile({ disabledTools: null })],
    ["blank disabled tool", withProfile({ disabledTools: [" "] })],
    ["nonstring disabled tool", withProfile({ disabledTools: [1] })],
    ["duplicate disabled tools", withProfile({ disabledTools: ["bash", "bash"] })],
  ];
  for (const [name, config] of invalidConfigs) {
    await assert.rejects(saveConfig({ config, revision: document.revision }), hasStatus(400), name);
  }
  assert.equal(await readFile(storagePath(), "utf8"), before);
  assert.deepEqual(await loadConfig(), document);
});

test("invalid persisted profiles and legacy schemas reject with 400", async () => {
  const valid = rawConfig("valid");
  for (const [name, section] of [
    ["array section", []],
    ["string section", "invalid"],
    ["unsupported version", { ...valid, version: 3 }],
    ["empty profiles", { ...valid, profiles: [] }],
    ["missing active profile", { ...valid, active: "missing" }],
    ["enabled legacy prompt missing", { enabled: true }],
    ["enabled legacy prompt null", { enabled: true, prompt: null }],
    ["nonstring legacy prompt", { enabled: false, prompt: 42 }],
    ["nonboolean legacy enabled", { enabled: "false", prompt: "text" }],
    ["null legacy enabled", { enabled: null, prompt: "text" }],
    ["disabled legacy prompt null", { enabled: false, prompt: null }],
  ] as [string, unknown][]) {
    await seedConfig({ "system-prompt": section });
    await assert.rejects(loadConfig(), hasStatus(400), name);
  }
});

test("profile order, active selection, blocks, variables, and exact text survive saves", async () => {
  const initial = await loadConfig();
  const config = rawConfig(" \r\n{{project.name}}\n\t ");
  config.profiles[0] = {
    ...config.profiles[0]!, id: "z-raw", name: "  Raw 界  ",
    variables: { "project.name": "  project\n", empty: "" },
  };
  config.profiles.push({
    id: "a-blocks", name: "Blocks", mode: "blocks", raw: "retained raw draft {{cwd}}",
    includeNew: false, interpolate: true, disabledTools: ["bash", "delegate"],
    variables: { cwd: "/custom", "section:context": "{{cwd}}", "with-dash": " 界 ", under_score: "", "project.name": "project" },
    blocks: [
      { id: "notes", name: "Notes", source: null, enabled: true, text: "  {{cwd}}\r\n\t " },
      { id: "tools", name: "Tools", source: "tools", enabled: false, text: null },
      { id: "context", name: "Context", source: "context", enabled: true, text: "" },
      { id: "persona", name: "Persona", source: "persona", enabled: true, text: "native override" },
      { id: "empty", name: "Empty", source: null, enabled: false, text: "" },
    ],
  });
  config.active = "a-blocks";

  const saved = await saveConfig({ config, revision: initial.revision });
  assert.deepEqual(saved.config, config);
  assert.notEqual(saved.revision, initial.revision);
  assert.deepEqual(await loadConfig(), saved);

  const reordered = structuredClone(config);
  reordered.active = "z-raw";
  reordered.profiles.reverse();
  reordered.profiles[0]!.blocks.reverse();
  const next = await saveConfig({ config: reordered, revision: saved.revision });
  assert.deepEqual(next.config, reordered);
  assert.deepEqual(await loadConfig(), next);
  const persisted = (await storedConfig())["system-prompt"];
  assert.deepEqual(persisted, reordered);
  assert.equal(Object.hasOwn(persisted, "history"), false);
  assert.equal((await storedHistory()).length, 2);
});

test("saving prompt settings preserves the complete agents and piutify sections", async () => {
  const siblings = {
    agents: { enabled: false, personas: ["reviewer", "builder"], options: { custom: "value", empty: "" } },
    piutify: { palette: "custom", colors: { accent: "#123456" }, enabled: true },
  };
  await seedConfig(siblings);
  const initial = await loadConfig();
  const saved = await saveConfig({ config: rawConfig("new prompt"), revision: initial.revision });
  const stored = await storedConfig();
  assert.deepEqual(stored.agents, siblings.agents);
  assert.deepEqual(stored.piutify, siblings.piutify);
  assert.deepEqual(Object.keys(stored).sort(), ["agents", "piutify", "system-prompt", "system-prompt-history"]);
  assert.deepEqual(await loadConfig(), saved);
});

test("history restores prior configs and stores snapshots without recursively copying history", async () => {
  const initial = await loadConfig();
  const first = await saveConfig({ config: rawConfig("first"), revision: initial.revision });
  const secondConfig = rawConfig("second");
  secondConfig.profiles[0]!.variables = { "project.name": "saved variable" };
  const second = await saveConfig({ config: secondConfig, revision: first.revision });
  const third = await saveConfig({ config: rawConfig("third"), revision: second.revision });
  const expected = [second.config, first.config, initial.config];
  assert.equal(third.history.length, expected.length);
  assert.equal(new Set(third.history.map((entry) => entry.id)).size, expected.length);
  for (const [index, summary] of third.history.entries()) {
    assert.deepEqual(Object.keys(summary).sort(), ["at", "id", "name"]);
    assert.ok(summary.id.length > 0);
    assert.ok(Number.isFinite(Date.parse(summary.at)));
    assert.deepEqual(await loadRevision(summary.id), { config: expected[index] });
  }
  assert.deepEqual(await loadConfig(), third, "reading a revision must not apply it");

  const archived = await loadRevision(third.history[1]!.id);
  const restored = await saveConfig({ config: archived.config, revision: third.revision });
  assert.deepEqual(restored.config, first.config);
  assert.equal(restored.revision, first.revision);
  assert.equal(restored.history.length, third.history.length + 1);
  assert.deepEqual(restored.history.slice(1), third.history);
  assert.deepEqual(await loadRevision(restored.history[0]!.id), { config: third.config });
  assert.deepEqual(await loadConfig(), restored);

  const history = await storedHistory();
  assert.deepEqual(history.map((entry) => entry.config), [third.config, ...expected]);
  for (const entry of history) {
    assert.equal(Object.hasOwn(entry.config, "history"), false);
    assert.equal(Object.hasOwn(entry.config, "revision"), false);
  }
});

test("repeated identical saves keep the revision and history unchanged", async () => {
  const initial = await loadConfig();
  assert.deepEqual(await saveConfig({ config: initial.config, revision: initial.revision }), initial);
  let document = await saveConfig({ config: rawConfig("same prompt"), revision: initial.revision });
  const expected = structuredClone(document);
  for (let index = 0; index < 3; index++) {
    document = await saveConfig({ config: structuredClone(document.config), revision: document.revision });
    assert.deepEqual(document, expected);
  }
  assert.equal((await storedHistory()).length, 1);
  assert.deepEqual(await loadConfig(), expected);
});

test("stale revisions reject with 409 and leave the winning config and history intact", async () => {
  const initial = await loadConfig();
  const saved = await saveConfig({ config: rawConfig("winner"), revision: initial.revision });
  const before = await readFile(storagePath(), "utf8");
  await assert.rejects(saveConfig({ config: rawConfig("stale draft"), revision: initial.revision }), hasStatus(409));
  await assert.rejects(saveConfig({ config: saved.config, revision: initial.revision }), hasStatus(409));
  assert.equal(await readFile(storagePath(), "utf8"), before);
  assert.deepEqual(await loadConfig(), saved);
});

test("queued atomic saves from the same revision allow exactly one winner", async () => {
  const initial = await loadConfig();
  const drafts = [rawConfig("concurrent first"), rawConfig("concurrent second")];
  const results = await Promise.allSettled(drafts.map((config) => saveConfig({ config, revision: initial.revision })));
  const successes = results.filter((result) => result.status === "fulfilled");
  const failures = results.filter((result) => result.status === "rejected");
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  hasStatus(409)(failures[0]!.reason);
  const winner = successes[0]!.value;
  assert.deepEqual(winner.config, drafts[results.findIndex((result) => result.status === "fulfilled")]);
  assert.equal(winner.history.length, 1, "the failed save must not add a snapshot");
  assert.deepEqual(await loadRevision(winner.history[0]!.id), { config: initial.config });
  assert.deepEqual(await loadConfig(), winner);
  const persisted = (await storedConfig())["system-prompt"];
  assert.deepEqual(persisted, winner.config);
  assert.equal(Object.hasOwn(persisted, "history"), false);
  assert.deepEqual((await storedHistory()).map((entry) => entry.config), [initial.config]);
});

test("history retains the newest 20 configs and stays within the archive byte limit", async () => {
  let document = await loadConfig();
  const previous: PromptConfig[] = [];
  let evictedId = "";
  for (let index = 0; index < 30; index++) {
    previous.push(structuredClone(document.config));
    document = await saveConfig({ config: rawConfig(`small revision ${index} 界`), revision: document.revision });
    assert.equal(document.history.length, Math.min(index + 1, 20));
    if (index === 0) evictedId = document.history[0]!.id;
  }
  const history = await storedHistory();
  const retained = previous.slice(-20).reverse();
  assert.equal(history.length, 20);
  assert.deepEqual(history.map((entry) => entry.config), retained);
  assert.deepEqual(history.map(({ config: _config, ...summary }) => summary), document.history);
  assert.ok(Buffer.byteLength(JSON.stringify(history), "utf8") <= 4 * 1024 * 1024);
  assert.deepEqual(await loadRevision(document.history[0]!.id), { config: retained[0] });
  assert.deepEqual(await loadRevision(document.history.at(-1)!.id), { config: retained.at(-1) });
  await assert.rejects(loadRevision(evictedId), hasStatus(404));
  assert.deepEqual(await loadConfig(), document);
});

test("missing revisions reject with 404 before and after history exists", async () => {
  await assert.rejects(loadRevision("missing"), hasStatus(404));
  const initial = await loadConfig();
  const saved = await saveConfig({ config: rawConfig("saved"), revision: initial.revision });
  await assert.rejects(loadRevision("missing"), hasStatus(404));
  assert.deepEqual(await loadConfig(), saved);
});

test("history commits in the config document and preserves a corrupt legacy archive", async () => {
  const config = rawConfig("active prompt");
  const archived = { ...rawConfig("archived prompt"), enabled: false };
  await seedConfig({
    "system-prompt": {
      ...config,
      history: [{ id: "kept", at: "2024-01-01T00:00:00.000Z", name: "Saved", config: archived }],
    },
  });
  await mkdir(dirname(historyPath()), { recursive: true });
  await writeFile(historyPath(), "{corrupt", "utf8");

  const loaded = await loadConfig();
  assert.deepEqual(loaded.history, [{ id: "kept", at: "2024-01-01T00:00:00.000Z", name: "Saved" }]);
  assert.deepEqual(await loadRevision("kept"), { config: archived });
  assert.equal(await readFile(`${historyPath()}.corrupt`, "utf8"), "{corrupt", "corrupt legacy archive is quarantined");

  const saved = await saveConfig({ config: rawConfig("next prompt"), revision: loaded.revision });
  assert.equal(saved.history.length, 2);
  const stored = await storedConfig() as unknown as Record<string, unknown> & {
    "system-prompt-history": { history: (RevisionSummary & { config: PromptConfig })[] };
  };
  const atomicHistory = stored["system-prompt-history"].history;
  assert.deepEqual(atomicHistory.map((entry) => entry.id), saved.history.map((entry) => entry.id));
  assert.deepEqual(atomicHistory.map((entry) => entry.config), [config, archived]);
  assert.deepEqual((await storedHistory()).map((entry) => entry.config), [config, archived]);
  assert.deepEqual(await loadConfig(), saved);
  assert.deepEqual(await loadRevision("kept"), { config: archived });
});

test("a malformed history section in the config document fails closed instead of being discarded", async () => {
  await seedConfig({ "system-prompt": rawConfig("active"), "system-prompt-history": { history: "broken" } });
  await assert.rejects(loadConfig(), hasStatus(500));
  await assert.rejects(loadRevision("anything"), hasStatus(500));
});
