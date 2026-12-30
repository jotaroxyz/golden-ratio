import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionCommandContext, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { readConfig, updateConfig } from "../config.ts";
import { isolated } from "../tests/isolate.ts";
import systemPrompt, { installSystemPrompt } from "./index.ts";
import { loadConfig, loadRevision, saveConfig } from "./config.ts";
import { capturePrompt } from "./host.ts";
import { usePromptPipeline } from "../prompt.ts";
import type { SessionGuard } from "../session-facts.ts";
import { compose } from "./engine.js";
import type { EditorState, PromptConfig, PromptDocument } from "./model.ts";
import { startEditor } from "./server.ts";

function editorToken(editor: string): string {
  return new URLSearchParams(new URL(editor).hash.replace(/^#/, "")).get("token") ?? "";
}

function endpoint(editor: string, path: string): string {
  const base = new URL(editor);
  base.hash = "";
  base.search = "";
  return new URL(path, base).href;
}

function withAuth(editor: string, init: RequestInit = {}): RequestInit {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${editorToken(editor)}` };
  return { ...init, headers };
}

const request = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
const post = (url: string, value: unknown) => request(endpoint(url, "/api/config"), withAuth(url, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
}));
const stateAt = async (url: string) => await (await request(endpoint(url, "/api/state"), withAuth(url))).json() as EditorState;

function editorUrl(session: AgentSession): string {
  const message = session.messages.findLast((item) => item.role === "custom" && item.customType === "system-prompt");
  assert.ok(message?.role === "custom" && typeof message.content === "string");
  return message.content;
}

const shutdown = async (session: AgentSession) => {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
};

test("authenticated workspace routes assemble both clients, validate saves, detect conflicts, and recover revisions", { timeout: 15000 }, async () => {
  await isolated("system-prompt-", async (root) => {
    const snapshot = await capturePrompt({ cwd: root }, { model: undefined });
    const editor = await startEditor({ state: async () => ({ ...await loadConfig(), snapshot, applied: null }), save: saveConfig, history: loadRevision });
    try {
      const origin = new URL(editor.url).origin;
      const token = editorToken(editor.url);
      assert.ok(token);
      assert.equal(new URL(editor.url).searchParams.get("token"), null);
      assert.match(editor.url, /#token=/);
      for (const route of ["/api/state", "/api/history"]) {
        assert.equal((await request(`${origin}${route}`)).status, 403);
        assert.equal((await request(`${origin}${route}?token=${encodeURIComponent(token)}`)).status, 403, "tokens in URLs must not authenticate");
      }
      assert.equal((await request(`${origin}/api/config`, { method: "POST", body: "{}" })).status, 403);
      const authenticated = await request(`${origin}/api/state`, withAuth(editor.url));
      assert.equal(authenticated.status, 200);
      assert.equal(authenticated.headers.get("set-cookie"), null, "bearer auth must not persist session cookies");
      assert.equal((await request(`${origin}/api/history?id=absent`, withAuth(editor.url))).status, 404);
      const page = await request(editor.url);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("cache-control"), "no-store");
      assert.equal(page.headers.get("referrer-policy"), "no-referrer");
      assert.equal(page.headers.get("x-frame-options"), "DENY");
      const csp = page.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /style-src 'self'/);
      assert.doesNotMatch(csp, /unsafe-inline/);
      const html = await page.text();
      assert.doesNotMatch(html, /__PAGE_(?:STYLE|SCRIPT)__|__INLINE_(?:CSS|JS)__/);
      assert.doesNotMatch(html, /<style[\s>]/);
      const scriptTag = /<script\s+src="([^"]+)"\s+defer><\/script>/.exec(html);
      assert.ok(scriptTag);
      const scriptPath = scriptTag[1]!;
      assert.ok(scriptPath.startsWith("/assets/"), "page must load scripts as static assets");
      const loaded = new Map<string, string>();
      const pendingModules = [scriptPath];
      while (pendingModules.length) {
        const modulePath = pendingModules.shift()!;
        if (loaded.has(modulePath)) continue;
        const moduleResponse = await request(`${origin}${modulePath}`);
        assert.equal(moduleResponse.status, 200, modulePath);
        assert.match(moduleResponse.headers.get("content-type") ?? "", /javascript/, modulePath);
        const moduleText = await moduleResponse.text();
        loaded.set(modulePath, moduleText);
        if (modulePath === scriptPath) new Script(moduleText, { filename: "system-prompt-workbench.js" });
        for (const match of moduleText.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
          const specifier = match[1]!;
          if (specifier.startsWith("/assets/")) pendingModules.push(specifier);
        }
        for (const match of moduleText.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["'](\.[^"']+)["']/g)) {
          pendingModules.push(new URL(match[1]!, `http://127.0.0.1${modulePath}`).pathname);
        }
      }
      assert.ok(loaded.size >= 3, "workbench import closure resolves bootstrap, client, and engine modules");
      assert.match([...loaded.values()].join("\n"), /PromptDocumentModel/);
      const styleTag = /<link\s+rel="stylesheet"\s+href="([^"]+)">/.exec(html);
      assert.ok(styleTag);
      const stylePath = styleTag[1]!;
      assert.ok(stylePath.startsWith("/assets/"), "page must load styles as static assets");
      const styleResponse = await request(`${origin}${stylePath}`);
      assert.equal(styleResponse.status, 200);
      assert.match(styleResponse.headers.get("content-type") ?? "", /text\/css/);
      const initial = await stateAt(editor.url);
      assert.equal(initial.config.version, 2);
      assert.equal(initial.config.enabled, false);
      assert.ok(initial.snapshot.sources.some((source) => source.id === "rules"));
      for (const value of [null, [], {}, { enabled: true, prompt: "old API shape" }, { config: initial.config }]) {
        assert.equal((await post(editor.url, value)).status, 400);
      }
      assert.equal((await request(endpoint(editor.url, "/api/config"), withAuth(editor.url, { method: "POST", body: "{broken" }))).status, 400);
      assert.equal((await request(endpoint(editor.url, "/missing"))).status, 403);
      assert.equal((await request(endpoint(editor.url, "/missing"), withAuth(editor.url))).status, 404);
      const config = structuredClone(initial.config);
      const prompt = `  </textarea><script>literal()</script> {{literal}}\n${"界".repeat(100_000)}\n `;
      config.enabled = true;
      config.profiles[0]!.mode = "raw";
      config.profiles[0]!.raw = prompt;
      const response = await post(editor.url, { config, revision: initial.revision });
      assert.equal(response.status, 200);
      const saved = await response.json() as PromptDocument;
      assert.deepEqual(saved.config, config);
      assert.deepEqual((await loadConfig()).config, config);
      assert.equal((await post(editor.url, { config: initial.config, revision: initial.revision })).status, 409);
      const recovered = await request(endpoint(editor.url, `/api/history?id=${saved.history[0]!.id}`), withAuth(editor.url));
      assert.equal(recovered.status, 200);
      assert.deepEqual(await recovered.json(), { config: initial.config });
      assert.equal((await request(endpoint(editor.url, "/api/history?id=absent"), withAuth(editor.url))).status, 404);
      assert.equal((await request(endpoint(editor.url, "/api/config"), withAuth(editor.url, { method: "POST", body: "x".repeat(4 * 1024 * 1024 + 1) }))).status, 413);
      assert.deepEqual((await loadConfig()).config, config, "invalid requests must preserve the winning configuration");
    } finally { editor.close(); editor.close(); }
    await assert.rejects(request(editor.url));
  });
});

test("editor close callback fires once when a panel closes", async () => {
  await isolated("system-prompt-", async (root) => {
    const snapshot = await capturePrompt({ cwd: root }, { model: undefined });
    let closes = 0;
    const editor = await startEditor({
      state: async () => ({ ...await loadConfig(), snapshot, applied: null }), save: saveConfig, history: loadRevision,
      onClose: () => { closes++; },
    });
    editor.close();
    editor.close();
    assert.equal(closes, 1);
  });
});

test("real SDK previews live inputs before a run and keeps global composition across workspaces", { timeout: 30000 }, async () => {
  await isolated("system-prompt-", async (root) => {
    const requests: { prompt: string; tools: string[] }[] = [];
    const errors: string[] = [];
    let beforeStarts = 0;
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{ id: "mock", name: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 128 }],
      streamSimple(model, context) {
        requests.push({ prompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages).map((tool) => tool.name) });
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id,
          stopReason: "stop", timestamp: Date.now(),
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
        return stream;
      },
    };
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const settingsManager = SettingsManager.inMemory({ packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } });
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "fixture.md"), "---\ntools: read, bash(echo), delegate\n---\nNATIVE_PERSONA");
    await writeFile(join(root, "agents", "other.md"), "---\ntools: read, bash(echo)\n---\nNATIVE_OTHER_PERSONA");
    await writeFile(join(root, "agents", "child.md"), "---\nmode: subagent\ndescription: NATIVE_CHILD\n---\nchild instructions");
    await updateConfig("agents", { persona: "fixture", retained: "keep" });
    await updateConfig("piutify", { theme: "keep" });
    const sessions = new Set<AgentSession>();
    const urls: string[] = [];
    async function startSession(project: string, cwd = root) {
      const resources = new DefaultResourceLoader({
        cwd, agentDir: root, settingsManager, noContextFiles: true,
        additionalExtensionPaths: ["../settings/index.ts", "../agents/index.ts"].map((path) => fileURLToPath(new URL(path, import.meta.url))),
        extensionFactories: [
          (pi) => {
            let rewriteContext = false;
            pi.on("before_agent_start", (event) => {
              beforeStarts++;
              rewriteContext = false;
              if (event.messageType !== "user") return;
              rewriteContext = event.prompt.startsWith("context rewrite");
              if (event.prompt === "upstream") event.systemPromptOptions.sections.fixture_upstream = "UPSTREAM_EXTENSION";
              if (event.prompt === "late section") event.systemPromptOptions.sections.late_section = "LATE_SECTION_TEXT";
              if (event.prompt === "upstream force") return { systemPrompt: event.systemPrompt + "\n\nUPSTREAM_FORCE" };
            });
            pi.on("context_with_system", (event) => {
              if (!rewriteContext) return;
              return { messages: [
                { role: "system" as const, content: "REQUEST_CONTEXT_REWRITE", toolsAdded: getCurrentTools(event.messages), timestamp: Date.now() },
                ...event.messages.filter((message) => message.role !== "system"),
              ] };
            });
          },
          systemPrompt,
          (pi) => {
            pi.on("before_agent_start", (event) => {
              if (event.messageType === "user" && event.prompt === "late") return { systemPrompt: event.systemPrompt + "\n\nLATE_PROMPT" };
            });
          },
        ],
        agentsFilesOverride: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: project }] }),
        appendSystemPromptOverride: () => ["NATIVE_ADDENDUM"],
      });
      await resources.reload();
      assert.deepEqual(resources.getExtensions().errors, []);
      const { session } = await createAgentSession({
        cwd, agentDir: root, resourceLoader: resources, modelRuntime: runtime, model: runtime.getModel("fixture", "mock")!,
        thinkingLevel: "off", settingsManager, sessionManager: SessionManager.inMemory(cwd),
      });
      sessions.add(session);
      await session.bindExtensions({ mode: "json", onError: (error) => errors.push(error.error) });
      return session;
    }
    async function persist(url: string, transform: (config: PromptConfig) => void) {
      const document = await loadConfig();
      transform(document.config);
      const response = await post(url, { config: document.config, revision: document.revision });
      assert.equal(response.status, 200);
      return await response.json() as PromptDocument;
    }
    try {
      const first = await startSession("NATIVE_PROJECT_V1 {{model}}");
      await first.prompt("/system-prompt");
      const url = editorUrl(first);
      urls.push(url);
      await first.prompt("/gr system-prompt");
      assert.equal(editorUrl(first), url, "reopening must reuse the session server");
      const initial = await stateAt(url);
      assert.equal(requests.length, 0);
      assert.equal(beforeStarts, 0, "opening and polling must not replay run hooks");
      assert.equal(initial.applied, null);
      for (const id of ["preamble", "tools", "rules", "docs", "addendum", "project_context", "cwd", "golden_ratio_persona", "golden_ratio_subagents"]) {
        assert.ok(initial.snapshot.sources.some((source) => source.id === id), `missing initial source: ${id}`);
      }
      assert.match(initial.snapshot.defaultPrompt, /NATIVE_PERSONA/);
      assert.match(initial.snapshot.defaultPrompt, /child: NATIVE_CHILD/);
      assert.equal(initial.snapshot.cwd, root.replace(/\\/g, "/"));
      assert.equal(initial.snapshot.model, "mock");
      assert.equal(initial.snapshot.provider, "fixture");
      assert.deepEqual(new Set(initial.snapshot.tools), new Set(["read", "bash", "delegate"]));
      assert.equal(compose(initial.config.profiles[0]!, initial.snapshot).prompt, initial.snapshot.defaultPrompt);
      assert.ok(initial.snapshot.sources.some((source) => source.id === "golden_ratio_persona" && source.kind === "extension"));
      assert.deepEqual(initial.snapshot.files, [{ path: join(root, "AGENTS.md"), content: "NATIVE_PROJECT_V1 {{model}}" }]);
      await first.prompt("/persona other");
      const other = await stateAt(url);
      assert.match(other.snapshot.defaultPrompt, /NATIVE_OTHER_PERSONA/);
      assert.doesNotMatch(other.snapshot.defaultPrompt, /NATIVE_PERSONA|golden_ratio_subagents/);
      assert.deepEqual(new Set(other.snapshot.tools), new Set(["read", "bash"]));
      await first.prompt("/persona none");
      const cleared = await stateAt(url);
      assert.doesNotMatch(cleared.snapshot.defaultPrompt, /NATIVE_PERSONA|NATIVE_OTHER_PERSONA/);
      assert.ok(cleared.snapshot.sources.some((source) => source.id === "golden_ratio_subagents"));
      assert.ok(cleared.snapshot.tools.includes("write"));
      assert.equal(requests.length, 0);
      assert.equal(beforeStarts, 0);
      await first.prompt("/persona fixture");
      await first.prompt("native");
      const nativePrompt = requests.at(-1)!.prompt;
      const tools = requests.at(-1)!.tools;
      assert.equal(nativePrompt, initial.snapshot.defaultPrompt, "the initial display must match the first real request");
      const nativeState = await stateAt(url);
      assert.equal(nativeState.snapshot.defaultPrompt, nativePrompt);
      assert.equal(nativeState.snapshot.sources.map((source) => source.text).join("\n\n"), nativePrompt);
      assert.equal(nativeState.applied!.prompt, nativePrompt);
      assert.deepEqual(new Set(tools), new Set(initial.snapshot.tools));
      await first.prompt("upstream");
      assert.match((await stateAt(url)).snapshot.defaultPrompt, /UPSTREAM_EXTENSION/);
      await first.prompt("/persona none");
      const upstreamCleared = await stateAt(url);
      assert.match(upstreamCleared.snapshot.defaultPrompt, /UPSTREAM_EXTENSION/);
      assert.doesNotMatch(upstreamCleared.snapshot.defaultPrompt, /NATIVE_PERSONA/);
      await first.prompt("/persona fixture");
      await first.prompt("upstream force");
      assert.equal((await stateAt(url)).snapshot.defaultPrompt, requests.at(-1)!.prompt);
      await first.prompt("/persona none");
      assert.doesNotMatch((await stateAt(url)).snapshot.defaultPrompt, /NATIVE_PERSONA|UPSTREAM_FORCE/);
      await first.prompt("/persona fixture");
      await first.prompt("native again");
      const saved = await persist(url, (config) => {
        config.enabled = true;
        const profile = config.profiles[0]!;
        profile.interpolate = true;
        profile.blocks = initial.snapshot.sources.map((source) => ({ id: source.id, name: source.name, source: source.id, enabled: source.id !== "tools", text: source.id === "rules" ? "CUSTOM_RULES {{cwd}}" : null }));
        const personaIndex = profile.blocks.findIndex((block) => block.source === "golden_ratio_persona");
        assert.ok(personaIndex >= 0);
        profile.blocks.unshift(profile.blocks.splice(personaIndex, 1)[0]!);
        profile.blocks.push({ id: "custom", name: "Response", source: null, enabled: true, text: "<response_format>\nCUSTOM_RESPONSE\n</response_format>" });
      });
      const composedState = await stateAt(url);
      await first.prompt("composed");
      const composedPrompt = requests.at(-1)!.prompt;
      assert.equal(composedPrompt, compose(composedState.config.profiles[0]!, composedState.snapshot).prompt, "browser preview and provider must use identical composition");
      assert.match(composedPrompt, /^<golden_ratio_persona>/);
      assert.ok(composedPrompt.includes(`CUSTOM_RULES ${root.replace(/\\/g, "/")}`));
      assert.match(composedPrompt, /NATIVE_PROJECT_V1 \{\{model\}\}/, "live sources must not interpolate project-file text");
      assert.doesNotMatch(composedPrompt, /<tools>/);
      assert.match(composedPrompt, /CUSTOM_RESPONSE/);
      assert.deepEqual(requests.at(-1)!.tools, tools, "removing prompt guidance must not remove executable tools");
      assert.equal((await stateAt(url)).applied!.prompt, composedPrompt);
      await first.extensionRunner.emit({ type: "agent_start" });
      assert.equal((await stateAt(url)).applied!.prompt, composedPrompt, "a run that stops before its first request must not replace the applied prompt");
      await first.extensionRunner.emit({ type: "agent_end", messages: [] });
      await first.prompt("late section");
      assert.match(requests.at(-1)!.prompt, /LATE_SECTION_TEXT/, "a section added after system-prompt must reach the provider");
      assert.ok((await stateAt(url)).snapshot.sources.some((source) => source.id === "late_section" && source.text.includes("LATE_SECTION_TEXT")), "the preview must read the finalized sections");
      await first.prompt("late");
      assert.match(requests.at(-1)!.prompt, /LATE_PROMPT$/);
      assert.equal((await stateAt(url)).applied!.prompt, requests.at(-1)!.prompt, "agent_start observes later run-hook overrides");
      await first.prompt("context rewrite while forced");
      assert.equal(requests.at(-1)!.prompt, composedPrompt);
      assert.equal((await stateAt(url)).applied!.prompt, composedPrompt, "native context observed before forced projection must not replace the applied prompt");
      await first.prompt("/persona none");
      assert.doesNotMatch((await stateAt(url)).snapshot.defaultPrompt, /NATIVE_PERSONA/, "idle removal must refresh captured bundle contributions");
      await first.prompt("persona removed");
      assert.doesNotMatch(requests.at(-1)!.prompt, /NATIVE_PERSONA/, "a removed live persona must not survive as a frozen snapshot");
      await shutdown(first);
      sessions.delete(first);
      const secondCwd = join(root, "second-project");
      await mkdir(secondCwd);
      const count = requests.length;
      const second = await startSession("NATIVE_PROJECT_V2 {{model}}", secondCwd);
      await second.prompt("/golden-ratio system-prompt");
      const secondUrl = editorUrl(second);
      urls.push(secondUrl);
      assert.notEqual(url, secondUrl);
      const restored = await stateAt(secondUrl);
      assert.equal(requests.length, count);
      assert.deepEqual(restored.config, saved.config, "a new workspace must load the globally saved configuration");
      assert.equal(restored.revision, saved.revision);
      assert.deepEqual(restored.history, saved.history);
      assert.equal(restored.applied, null);
      assert.notEqual(restored.snapshot.cwd, initial.snapshot.cwd);
      assert.equal(restored.snapshot.cwd, secondCwd.replace(/\\/g, "/"));
      assert.deepEqual(restored.snapshot.files, [{ path: join(secondCwd, "AGENTS.md"), content: "NATIVE_PROJECT_V2 {{model}}" }]);
      assert.match(restored.snapshot.defaultPrompt, /NATIVE_PERSONA/);
      assert.match(restored.snapshot.defaultPrompt, /child: NATIVE_CHILD/);
      assert.doesNotMatch(restored.snapshot.defaultPrompt, /NATIVE_PROJECT_V1/);
      await second.prompt("new project context");
      assert.equal(requests.at(-1)!.prompt, compose(restored.config.profiles[0]!, restored.snapshot).prompt);
      assert.match(requests.at(-1)!.prompt, /NATIVE_PROJECT_V2/);
      assert.doesNotMatch(requests.at(-1)!.prompt, /NATIVE_PROJECT_V1/);
      assert.ok(requests.at(-1)!.prompt.includes(`CUSTOM_RULES ${secondCwd.replace(/\\/g, "/")}`));
      assert.equal((await stateAt(secondUrl)).applied!.prompt, requests.at(-1)!.prompt);
      const literal = "  ONLY_MY_PROMPT\n{{cwd}} ${literal}\n</textarea><script>literal()</script>\n ";
      await persist(secondUrl, (config) => {
        config.profiles.push({ id: "raw", name: "Raw", mode: "raw", raw: literal, blocks: [], includeNew: false, interpolate: false, variables: {}, disabledTools: [] });
        config.active = "raw";
      });
      await second.prompt("literal profile");
      assert.equal(requests.at(-1)!.prompt, literal);
      assert.equal((await stateAt(secondUrl)).applied!.prompt, literal);
      await persist(secondUrl, (config) => { config.profiles.find((profile) => profile.id === "raw")!.raw = ""; });
      await second.prompt("empty");
      assert.equal(requests.at(-1)!.prompt, "");
      const empty = await stateAt(secondUrl);
      assert.equal(empty.applied!.prompt, "");
      assert.match(empty.snapshot.defaultPrompt, /NATIVE_PERSONA|NATIVE_PROJECT_V2/);
      await persist(secondUrl, (config) => { config.enabled = false; });
      await second.prompt("default again");
      const defaults = await stateAt(secondUrl);
      assert.equal(requests.at(-1)!.prompt, defaults.snapshot.defaultPrompt);
      assert.match(requests.at(-1)!.prompt, /NATIVE_PROJECT_V2/);
      assert.match(requests.at(-1)!.prompt, /NATIVE_PERSONA/);
      assert.match(requests.at(-1)!.prompt, /NATIVE_ADDENDUM/);
      assert.doesNotMatch(requests.at(-1)!.prompt, /CUSTOM_RULES|CUSTOM_RESPONSE/);
      assert.deepEqual(requests.at(-1)!.tools, tools);
      assert.equal(defaults.applied!.profile, null);
      assert.equal(defaults.applied!.prompt, requests.at(-1)!.prompt);
      await second.prompt("context rewrite");
      assert.equal(requests.at(-1)!.prompt, "REQUEST_CONTEXT_REWRITE");
      assert.equal((await stateAt(secondUrl)).applied!.prompt, requests.at(-1)!.prompt, "unforced request context is observed after earlier context handlers");
      await second.prompt("late");
      assert.match(requests.at(-1)!.prompt, /LATE_PROMPT$/);
      assert.equal((await stateAt(secondUrl)).applied!.prompt, requests.at(-1)!.prompt);
      await persist(secondUrl, (config) => {
        config.enabled = true; config.active = config.profiles[0]!.id; config.profiles[0]!.disabledTools = ["bash"];
      });
      const disabledPreview = await stateAt(secondUrl);
      assert.deepEqual(new Set(disabledPreview.snapshot.tools), new Set(["read", "bash", "delegate"]), "live snapshot stays profile-independent");
      assert.deepEqual(new Set(compose(disabledPreview.config.profiles[0]!, disabledPreview.snapshot).tools), new Set(["read", "delegate"]), "the preview reflects profile-disabled tools");
      await second.prompt("disabled bash");
      assert.deepEqual(new Set(requests.at(-1)!.tools), new Set(["read", "delegate"]));
      assert.equal(requests.at(-1)!.prompt, compose(disabledPreview.config.profiles[0]!, disabledPreview.snapshot).prompt, "browser preview reflects disabled tools in the prompt");
      await persist(secondUrl, (config) => { config.profiles[0]!.disabledTools = []; });
      const restoredPreview = await stateAt(secondUrl);
      assert.deepEqual(new Set(compose(restoredPreview.config.profiles[0]!, restoredPreview.snapshot).tools), new Set(["read", "bash", "delegate"]), "clearing disabled tools restores the preview");
      await second.prompt("restored bash");
      assert.deepEqual(new Set(requests.at(-1)!.tools), new Set(["read", "bash", "delegate"]));
      await persist(secondUrl, (config) => { config.profiles[0]!.disabledTools = ["delegate"]; });
      const delegatePreview = await stateAt(secondUrl);
      assert.doesNotMatch(compose(delegatePreview.config.profiles[0]!, delegatePreview.snapshot).prompt, /golden_ratio_subagents/);
      await second.prompt("disabled delegate");
      assert.deepEqual(new Set(requests.at(-1)!.tools), new Set(["read", "bash"]));
      assert.equal(requests.at(-1)!.prompt, compose(delegatePreview.config.profiles[0]!, delegatePreview.snapshot).prompt, "browser preview drops disabled delegation instructions");
      await persist(secondUrl, (config) => { config.enabled = false; config.profiles[0]!.disabledTools = ["bash"]; });
      await second.prompt("inactive disabled tools");
      assert.deepEqual(new Set(requests.at(-1)!.tools), new Set(["read", "bash", "delegate"]));
      const stored = await readConfig();
      assert.deepEqual(stored.agents, { persona: "fixture", retained: "keep" });
      assert.deepEqual(stored.piutify, { theme: "keep" });
      assert.deepEqual(errors, []);
    } finally { for (const session of sessions) await shutdown(session); }
    for (const url of urls) await assert.rejects(request(url));
  });
});

test("session_tree rebinds the open workbench to the refreshed guard identity", { timeout: 10000 }, async () => {
  await isolated("system-prompt-", async () => {
    const listeners = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
    let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    let published = "";
    const pi = {
      events: new EventEmitter(),
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(handler);
        listeners.set(event, list);
        return () => void list.splice(list.indexOf(handler), 1);
      },
      registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
      getActiveTools: () => ["read"],
      sendMessage: (message: { content: string }) => { published = message.content; },
    } as unknown as ExtensionAPI;
    let generation = 1;
    const guard: SessionGuard = {
      identity: () => ({ key: "fixture", generation }),
      isCurrent: (identity) => identity?.key === "fixture" && identity.generation === generation,
    };
    installSystemPrompt(pi, usePromptPipeline(pi), guard);
    const ctx = {
      mode: "rpc", hasUI: false, isIdle: () => true, getSystemPromptOptions: () => ({ cwd: process.cwd() }),
      ui: { notify: () => {} },
    } as unknown as ExtensionCommandContext;
    try {
      await command!("", ctx);
      assert.ok(published.startsWith("http://"));
      const notifications: string[] = [];
      for (const mode of ["tui", "rpc"]) {
        const uiCtx = { ...ctx, mode, hasUI: true, ui: { notify: (message: string) => notifications.push(message) } } as unknown as ExtensionCommandContext;
        await command!("", uiCtx);
      }
      assert.deepEqual(notifications, [`open · ${published}`, `open · ${published}`]);
      const token = editorToken(published);
      const origin = new URL(published).origin;
      const readState = () => request(`${origin}/api/state`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal((await readState()).status, 200);
      generation++;
      for (const handler of listeners.get("session_tree") ?? []) await handler({}, ctx);
      assert.equal((await readState()).status, 200);
    } finally {
      for (const handler of listeners.get("session_shutdown") ?? []) await handler({}, ctx);
    }
  });
});

test("shutdown suppresses stale commands when native snapshot capture overlaps startup", { timeout: 10000 }, async () => {
  const hooks = new Map<string, () => Promise<void>>();
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let notifications = 0;
  const pi = {
    events: new EventEmitter(),
    on: (event: string, hook: () => Promise<void>) => hooks.set(event, hook),
    registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
    getActiveTools: () => [],
  } as unknown as ExtensionAPI;
  systemPrompt(pi);
  const ctx = { mode: "rpc", hasUI: true, getSystemPromptOptions: () => ({ cwd: process.cwd() }), ui: { notify: () => { notifications++; } } } as unknown as ExtensionCommandContext;
  const opening = command!("", ctx);
  await hooks.get("session_shutdown")!();
  await opening;
  await hooks.get("session_shutdown")!();
  assert.equal(notifications, 0);
});
