import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionContext, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { parsePersona } from "./personas.ts";
import { Subagents } from "./subagents.ts";

const usage = () => ({
  input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

test("subagent auto-resume keeps retrying failures until one succeeds", { timeout: 30000 }, async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-auto-resume-");
  let failures = 5;
  const requests: { roles: string[]; errors: number }[] = [];
  const provider: ProviderConfig = {
    api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
    models: [{
      id: "mock", name: "mock", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
    }],
    streamSimple(model, context) {
      const messages = context.messages as unknown as readonly { role: string; stopReason?: string }[];
      requests.push({
        roles: messages.map((message) => message.role),
        errors: messages.filter((message) => message.role === "assistant" && message.stopReason === "error").length,
      });
      const stream = createAssistantMessageEventStream();
      const fail = failures > 0;
      if (fail) failures--;
      const message: AssistantMessage = {
        role: "assistant", content: fail ? [] : [{ type: "text", text: "finished" }],
        api: model.api, provider: model.provider, model: model.id,
        stopReason: fail ? "error" : "stop", errorMessage: fail ? "fixture failure" : undefined,
        usage: usage(), timestamp: Date.now(),
      };
      queueMicrotask(() => {
        if (fail) stream.push({ type: "error", reason: "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    },
  };
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider("fixture", provider);
  const model = runtime.getModel("fixture", "mock");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false },
  });
  const parentManager = SessionManager.create(root, root);
  const context = {
    cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
    modelRegistry: {
      getRegisteredProviderIds: () => ["fixture"],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => provider,
    },
    isProjectTrusted: () => false,
    abort: () => {},
  } as unknown as ExtensionContext;
  let failSetup = false;
  let settingsCalls = 0;
  const pi = {
    getSettings: () => {
      settingsCalls++;
      if (failSetup) throw new Error("fixture setup failure");
      return settingsManager.getSettings();
    },
    appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
  } as unknown as ExtensionAPI;
  const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
  const agents = new Subagents(pi, () => context, () => true);
  const disabled = new Subagents(pi, () => context, () => false);
  try {
    const started = Date.now();
    const result = await agents.delegate({ id: "a", persona: "worker", task: "ship" }, [persona]);
    assert.equal(result.status, "done");
    assert.equal(result.output, "finished");
    assert.equal(requests.length, 6, "five failures each resume until the sixth request succeeds");
    assert.ok(Date.now() - started >= 1400, "auto-resume backs off instead of looping tightly");
    for (const request of requests) {
      assert.equal(request.errors, 0, "failed assistant responses stay out of provider context");
      assert.deepEqual(request.roles, requests[0]!.roles, "each resume replays the clean request");
    }
    const child = agents.list().find((item) => item.id === "a")!;
    assert.equal(child.error, undefined);
    assert.equal(child.status, "done");

    failures = 1;
    const before = requests.length;
    const failed = await disabled.delegate({ id: "b", persona: "worker", task: "ship" }, [persona]);
    assert.equal(failed.status, "error");
    assert.equal(requests.length, before + 1, "disabled auto-resume leaves a failure settled");

    failSetup = true;
    const setupCalls = settingsCalls;
    const setup = await agents.delegate({ id: "c", persona: "worker", task: "ship setup" }, [persona]);
    assert.equal(setup.status, "error");
    assert.equal(setup.output, "fixture setup failure");
    assert.equal(settingsCalls, setupCalls + 1, "setup failures must not auto-resume");
    failSetup = false;
    const recovered = await agents.delegate({ id: "c", task: "ship setup" }, [persona]);
    assert.equal(recovered.status, "done");

    const promptChild = agents.list().find((item) => item.id === "a")!;
    const session = promptChild.session!;
    const originalPrompt = session.prompt.bind(session);
    const promptCalls: string[] = [];
    let promptFailed = false;
    const promptMock = t.mock.method(session, "prompt", async (task: string, options?: Parameters<typeof session.prompt>[1]) => {
      promptCalls.push(task);
      if (!promptFailed) {
        promptFailed = true;
        throw new Error("fixture prompt failure");
      }
      return originalPrompt(task, options);
    });
    const preserved = await agents.delegate({ id: "a", task: "preserve original task" }, [persona]);
    assert.equal(preserved.status, "done");
    assert.deepEqual(promptCalls, ["preserve original task", "preserve original task"]);
    promptMock.mock.restore();
  } finally {
    await agents.close();
    await disabled.close();
    await restore();
  }
});
