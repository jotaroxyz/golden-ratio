import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "../agents/index.ts";
import { configPath, readConfig, readSection, updateConfig, updateSection } from "../config.ts";
import {
  DEFAULT_CONFIG as DEFAULT_FLEX_CONFIG,
  loadConfigSnapshot as loadFlexSnapshot,
  sanitizeConfig as sanitizeFlexConfig,
  saveConfig as saveFlexConfig,
} from "../flex/config.ts";
import "../piutify/config.ts";
import "../qol/index.ts";
import {
  ConfigError,
  loadConfig as loadPromptConfig,
  loadRevision as loadPromptRevision,
  saveConfig as savePromptConfig,
} from "../system-prompt/config.ts";
import type { PromptConfig } from "../system-prompt/model.ts";

async function isolated(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    await run(root);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
}

function promptConfig(disabledTools: string[]): PromptConfig {
  return {
    version: 2,
    enabled: true,
    active: "custom",
    profiles: [{
      id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
      includeNew: true, interpolate: false, variables: {}, disabledTools,
    }],
  };
}

test("config sections round-trip typed updates, sanitize invalid data, and keep flex snapshots aligned", async () => {
  await isolated("golden-ratio-seams-config-", async () => {
    assert.deepEqual(await readSection("agents"), { directory: undefined, persona: undefined });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true,
    });
    assert.deepEqual(await readSection("qol"), { history: true, shellEdits: true, bashqol: true, repeatGuard: false });
    assert.deepEqual(await readSection("flex"), DEFAULT_FLEX_CONFIG);
    assert.deepEqual(await readSection("system-prompt"), {
      config: {
        version: 2, enabled: false, active: "custom",
        profiles: [{
          id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
          includeNew: true, interpolate: false, variables: {}, disabledTools: [],
        }],
      },
      history: [],
    });

    const prompt = promptConfig(["write"]);
    const document = await loadPromptConfig();
    const saved = await savePromptConfig({ config: prompt, revision: document.revision });
    assert.deepEqual(saved.config, prompt);
    assert.deepEqual((await loadPromptConfig()).config, prompt);
    const nextPrompt = promptConfig([]);
    const savedNext = await savePromptConfig({ config: nextPrompt, revision: saved.revision });
    assert.equal(savedNext.history[0]?.name, "Custom");
    assert.deepEqual(await loadPromptRevision(savedNext.history[0].id), { config: prompt });
    assert.deepEqual((await loadPromptConfig()).config, nextPrompt);

    await updateSection("agents", { persona: "writer" });
    await updateSection("agents", { directory: "agents-dir" });
    assert.deepEqual(await readSection("agents"), { directory: "agents-dir", persona: "writer" });
    await updateSection("piutify", { sidebar: true, conversationWidth: 120 });
    await updateSection("piutify", { minimalPrompt: false });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: true, centerConversation: false, conversationWidth: 120, minimalPrompt: false, toolPreviews: true,
    });
    await updateSection("qol", { history: false });
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: true, bashqol: true, repeatGuard: false });

    const flexNext = sanitizeFlexConfig({
      source: "longest",
      presence: {
        ...DEFAULT_FLEX_CONFIG.presence,
        clientId: " 1234567890123 ",
        updateIntervalSec: 9999,
        buttons: [{ label: " Docs ", url: " https://example.com/a " }, { label: "", url: "ftp://bad" }],
      },
      widget: { ...DEFAULT_FLEX_CONFIG.widget, enabled: true, port: 5000, key: " key with spaces " },
      usage: { extraSessionDirs: [" /tmp/extra ", "   "] },
    });
    const updatedFlex = await updateSection("flex", () => flexNext);
    assert.deepEqual(updatedFlex, flexNext);
    assert.deepEqual(await readSection("flex"), flexNext);
    assert.equal(flexNext.presence.updateIntervalSec, 3600);
    assert.deepEqual(flexNext.presence.buttons, [{ label: "Docs", url: "https://example.com/a" }]);
    assert.equal(flexNext.widget.key, "keywithspaces");
    assert.deepEqual(flexNext.usage.extraSessionDirs, ["/tmp/extra"]);

    const currentPrompt = await readSection("system-prompt");
    const updatedPrompt = await updateSection("system-prompt", (current) => ({ config: nextPrompt, history: current.history }));
    assert.deepEqual(updatedPrompt, { config: nextPrompt, history: currentPrompt.history });
    assert.deepEqual(await readSection("system-prompt"), updatedPrompt);

    await updateConfig("unrelated", { keep: true, nested: { value: 1 } });
    await Promise.all([
      updateSection("agents", { persona: "concurrent-writer" }),
      updateSection("piutify", { toolPreviews: false }),
      updateSection("qol", { shellEdits: false }),
      updateSection("flex", { source: "latest" }),
      updateSection("system-prompt", (current) => ({ config: { ...current.config, enabled: true }, history: current.history })),
    ]);
    assert.deepEqual((await readConfig()).unrelated, { keep: true, nested: { value: 1 } });
    assert.deepEqual(await readSection("agents"), { directory: "agents-dir", persona: "concurrent-writer" });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: true, centerConversation: false, conversationWidth: 120, minimalPrompt: false, toolPreviews: false,
    });
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: false, bashqol: true, repeatGuard: false });
    assert.equal((await readSection("system-prompt")).config.enabled, true);

    const snapshot = loadFlexSnapshot();
    const parsedFlex = await readSection("flex");
    const rawConfig = await readConfig();
    assert.deepEqual(snapshot.config, parsedFlex);
    assert.equal(parsedFlex.source, "latest");
    assert.deepEqual(snapshot.config, sanitizeFlexConfig(rawConfig.flex));
    assert.equal(snapshot.stamp, createHash("sha256").update(await readFile(configPath(), "utf8")).digest("hex"));

    const savedFlex = sanitizeFlexConfig({ ...snapshot.config, widget: { ...snapshot.config.widget, port: 6000 } });
    await saveFlexConfig(savedFlex);
    assert.deepEqual(loadFlexSnapshot().config, savedFlex);
    assert.deepEqual(await readSection("flex"), savedFlex);
    assert.deepEqual((await readConfig()).unrelated, { keep: true, nested: { value: 1 } });

    await updateConfig("piutify", () => ({ sidebar: "yes", conversationWidth: -4 }));
    assert.deepEqual(await readSection("piutify"), {
      sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true,
    });
    await updateConfig("flex", () => ({
      source: "bogus",
      presence: { updateIntervalSec: "nope", buttons: [{ label: "ok", url: "not-a-url" }] },
      widget: { port: "bad" },
      usage: { extraSessionDirs: [1, "  ", " /kept "] },
    }));
    assert.deepEqual(await readSection("flex"), {
      source: "latest",
      presence: DEFAULT_FLEX_CONFIG.presence,
      widget: DEFAULT_FLEX_CONFIG.widget,
      usage: { extraSessionDirs: ["/kept"] },
    });
    await updateConfig("agents", () => ({ persona: 42 }));
    await assert.rejects(readSection("agents"), /agents\.persona must be a string/);
    await updateSection("agents", { persona: "fixed" });
    assert.deepEqual(await readSection("agents"), { directory: undefined, persona: "fixed" });
    await updateConfig("system-prompt", () => ({ version: 3 }));
    await assert.rejects(readSection("system-prompt"), (error: unknown) => error instanceof ConfigError && error.status === 400);
    await updateConfig("system-prompt", () => ({ ...nextPrompt, history: [] }));
    assert.deepEqual(await readSection("system-prompt"), { config: nextPrompt, history: [] });
  });
});
