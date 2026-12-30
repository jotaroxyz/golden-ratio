import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { isolated } from "./isolate.ts";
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
    assert.deepEqual(await readSection("qol"), { history: true, shellEdits: false, bashqol: true, repeatGuard: false, autoResume: false });
    assert.deepEqual(await readSection("flex"), DEFAULT_FLEX_CONFIG);
    assert.deepEqual(await readSection("system-prompt"), {
      config: {
        version: 2, enabled: false, active: "custom",
        profiles: [{
          id: "custom", name: "Custom", mode: "blocks", raw: "", blocks: [],
          includeNew: true, interpolate: false, variables: {}, disabledTools: [],
        }],
      },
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
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: false, bashqol: true, repeatGuard: false, autoResume: false });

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
    const updatedPrompt = await updateSection("system-prompt", { config: nextPrompt });
    assert.deepEqual(updatedPrompt, { config: nextPrompt });
    assert.equal(updatedPrompt.config.enabled, currentPrompt.config.enabled);
    assert.deepEqual(await readSection("system-prompt"), updatedPrompt);

    await updateConfig("unrelated", { keep: true, nested: { value: 1 } });
    await Promise.all([
      updateSection("agents", { persona: "concurrent-writer" }),
      updateSection("piutify", { toolPreviews: false }),
      updateSection("qol", { shellEdits: true }),
      updateSection("flex", { source: "latest" }),
      updateSection("system-prompt", (current) => ({ config: { ...current.config, enabled: true } })),
    ]);
    assert.deepEqual((await readConfig()).unrelated, { keep: true, nested: { value: 1 } });
    assert.deepEqual(await readSection("agents"), { directory: "agents-dir", persona: "concurrent-writer" });
    assert.deepEqual(await readSection("piutify"), {
      sidebar: true, centerConversation: false, conversationWidth: 120, minimalPrompt: false, toolPreviews: false,
    });
    assert.deepEqual(await readSection("qol"), { history: false, shellEdits: true, bashqol: true, repeatGuard: false, autoResume: false });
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
    await updateConfig("qol", () => ({ history: "no", shellEdits: 0, bashqol: null, repeatGuard: "yes", autoResume: 1 }));
    assert.deepEqual(await readSection("qol"), {
      history: true, shellEdits: false, bashqol: true, repeatGuard: false, autoResume: false,
    });
    await updateConfig("qol", () => "not-an-object" as unknown as Record<string, unknown>);
    assert.deepEqual(await readSection("qol"), {
      history: true, shellEdits: false, bashqol: true, repeatGuard: false, autoResume: false,
    });
    await updateConfig("agents", () => ({ persona: 42 }));
    await assert.rejects(readSection("agents"), /agents\.persona must be a string/);
    await assert.rejects(updateSection("agents", { persona: "fixed" }), /agents\.persona must be a string/);
    await updateConfig("agents", () => ({ persona: "fixed" }));
    assert.deepEqual(await readSection("agents"), { directory: undefined, persona: "fixed" });
    await updateConfig("system-prompt", () => ({ version: 3 }));
    await assert.rejects(readSection("system-prompt"), (error: unknown) => error instanceof ConfigError && error.status === 400);
    await updateConfig("system-prompt", () => ({ ...nextPrompt }));
    assert.deepEqual(await readSection("system-prompt"), { config: nextPrompt });
  });
});

test("section updates validate and canonicalize object and function patches before persisting", async () => {
  await isolated("golden-ratio-config-schema-fixes-", async () => {
    await updateSection("piutify", { sidebar: true });

    const beforeInvalid = await readConfig();
    await assert.rejects(updateSection("agents", { persona: 42 } as never), /agents\.persona must be a string/);
    await assert.rejects(updateSection("agents", () => ({ persona: 42 }) as never), /agents\.persona must be a string/);
    assert.deepEqual(await readConfig(), beforeInvalid);

    const sanitized = await updateSection("piutify", { sidebar: "yes", conversationWidth: -4 } as never);
    assert.deepEqual(sanitized, {
      sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true,
    });
    assert.deepEqual(await readSection("piutify"), sanitized);
    assert.deepEqual((await readConfig()).piutify, sanitized);

    const flex = await updateSection("flex", () => ({
      source: "bogus",
      presence: { clientId: " 123 " },
      widget: { port: 1 },
      usage: { extraSessionDirs: [1, " /kept "] },
    }) as never);
    const expectedFlex = {
      ...DEFAULT_FLEX_CONFIG,
      presence: { ...DEFAULT_FLEX_CONFIG.presence, clientId: "123" },
      widget: { ...DEFAULT_FLEX_CONFIG.widget, port: 1024 },
      usage: { extraSessionDirs: ["/kept"] },
    };
    assert.deepEqual(flex, expectedFlex);
    assert.deepEqual(await readSection("flex"), expectedFlex);
    assert.deepEqual((await readConfig()).flex, expectedFlex);

    const qol = await updateSection("qol", {
      history: "no", shellEdits: 0, bashqol: null, repeatGuard: "yes", autoResume: 1,
    } as never);
    assert.deepEqual(qol, {
      history: true, shellEdits: false, bashqol: true, repeatGuard: false, autoResume: false,
    });
    assert.deepEqual(await readSection("qol"), qol);
    assert.deepEqual((await readConfig()).qol, qol);

    const first = promptConfig(["write"]);
    assert.deepEqual(await updateSection("system-prompt", { config: first }), { config: first });
    assert.deepEqual((await readConfig())["system-prompt"], first);
    assert.equal(Object.hasOwn((await readConfig())["system-prompt"] as object, "config"), false);

    const second = { ...first, enabled: false };
    assert.deepEqual(await updateSection("system-prompt", () => ({ config: second })), { config: second });
    assert.deepEqual((await readConfig())["system-prompt"], second);

    const beforeInvalidPrompt = await readConfig();
    const invalidPrompt = { ...first, version: 3 } as unknown as PromptConfig;
    await assert.rejects(updateSection("system-prompt", { config: invalidPrompt }), (error: unknown) => error instanceof ConfigError && error.status === 400);
    await assert.rejects(updateSection("system-prompt", () => ({ config: invalidPrompt })), (error: unknown) => error instanceof ConfigError && error.status === 400);
    assert.deepEqual(await readConfig(), beforeInvalidPrompt);

    await updateConfig("system-prompt", () => ({ config: first }));
    assert.deepEqual(await readSection("system-prompt"), { config: first });
    assert.deepEqual(await updateSection("system-prompt", { config: second }), { config: second });
    assert.deepEqual((await readConfig())["system-prompt"], second);
  });
});
