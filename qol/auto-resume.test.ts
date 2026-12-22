import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AUTO_RESUME } from "../session.ts";
import { registerAutoResume, registerContinueCommand } from "./auto-resume.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function fixture(enabled = true) {
  const handlers = new Map<string, Handler[]>();
  const sent: { message: unknown; options: unknown }[] = [];
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const notifications: { message: string; type: string | undefined }[] = [];
  const state = { enabled, idle: true };
  const ctx = {
    mode: "json", cwd: "/",
    sessionManager: { getSessionId: () => "auto-resume-test", getEntries: () => [] },
    isIdle: () => state.idle,
    ui: { notify: (message: string, type?: string) => { notifications.push({ message, type }); } },
  };
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    getThinkingLevel: () => "off",
    sendMessage(message: unknown, options: unknown) {
      sent.push({ message, options });
    },
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;
  registerAutoResume(pi, () => state.enabled);
  registerContinueCommand(pi);
  const emit = (event: string, payload: unknown) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx) ?? result;
    return result;
  };
  const fail = async () => {
    emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
    emit("agent_settled", { type: "agent_settled", aborted: false });
  };
  return { sent, state, emit, fail, ctx, commands, notifications };
}

test("every consecutive failure resumes without a retry cap", async () => {
  const f = fixture();
  for (let attempt = 1; attempt <= 8; attempt++) {
    await f.fail();
    assert.equal(f.sent.length, attempt, `attempt ${attempt} should resume`);
    assert.deepEqual(f.sent.at(-1), {
      message: { customType: AUTO_RESUME, content: "", display: false },
      options: { triggerTurn: true },
    });
  }
});

test("successful runs, user aborts, and disabled config never resume", async () => {
  const f = fixture();
  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 0, "a successful run stays settled");

  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
  f.emit("agent_settled", { type: "agent_settled", aborted: true });
  assert.equal(f.sent.length, 0, "a user abort stays stopped");

  f.state.enabled = false;
  await f.fail();
  assert.equal(f.sent.length, 0, "disabled auto-resume leaves the failure settled");
});

test("only failed responses or response-less compaction failures resume", () => {
  const f = fixture();
  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  f.emit("session_compact_failed", { type: "session_compact_failed", willRetry: false, aborted: false });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 0, "post-response threshold compaction failure is housekeeping");

  f.emit("session_compact_failed", { type: "session_compact_failed", willRetry: true, aborted: false });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 0, "a retrying compaction is not settled yet");

  f.emit("session_compact_failed", { type: "session_compact_failed", willRetry: false, aborted: false });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 1, "a response-less settled compaction failure resumes");

  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
  f.emit("session_compact_failed", { type: "session_compact_failed", willRetry: false, aborted: false });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 2, "a failed response still resumes when recovery compaction fails");

  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "error" } });
  f.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.sent.length, 2, "a later successful response clears the run failure");
});

test("failed responses and synthetic resume messages stay out of model context", () => {
  const f = fixture();
  const kept = [
    { role: "user", content: [{ type: "text", text: "work" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }], stopReason: "stop" },
    { role: "custom", customType: "other", content: "kept", display: false },
  ];
  const messages = [
    ...kept,
    { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
    { role: "custom", customType: AUTO_RESUME, content: "", display: false },
  ];
  const result = f.emit("context", { type: "context", messages }) as { messages: unknown[] };
  assert.deepEqual(result.messages, kept);
});

test("/continue resumes an idle session without enabling auto-resume or polluting the context", async () => {
  const f = fixture(false);
  const command = f.commands.get("continue");
  assert.ok(command);
  await command.handler("", f.ctx as never);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent.at(-1), {
    message: { customType: AUTO_RESUME, content: "", display: false },
    options: { triggerTurn: true },
  });
  const kept = [
    { role: "user", content: [{ type: "text", text: "work" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }], stopReason: "stop" },
  ];
  const result = f.emit("context", {
    type: "context",
    messages: [...kept, { role: "custom", customType: AUTO_RESUME, content: "", display: false }],
  }) as { messages: unknown[] };
  assert.deepEqual(result.messages, kept);

  f.state.idle = false;
  await command.handler("", f.ctx as never);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.notifications, [{ message: "agent is still running", type: "warning" }]);
});

test("real session resumes automatically after failed responses", { timeout: 30000 }, async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { isolateAgentDir } = await import("../tests/isolate.ts");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const {
    createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  } = await import("@earendil-works/pi-coding-agent");
  const { root, restore } = await isolateAgentDir("golden-ratio-auto-resume-main-");
  let failures = 3;
  const requests: { roles: string[]; errors: number }[] = [];
  const usage = () => ({
    input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  try {
    const provider = {
      api: "openai-completions" as const, apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{
        id: "mock", name: "mock", reasoning: false, input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
      }],
      streamSimple(model: any, context: any) {
        const messages = context.messages as readonly { role: string; stopReason?: string }[];
        requests.push({
          roles: messages.map((message) => message.role),
          errors: messages.filter((message) => message.role === "assistant" && message.stopReason === "error").length,
        });
        const stream = createAssistantMessageEventStream();
        const fail = failures > 0;
        if (fail) failures--;
        const message = {
          role: "assistant" as const, content: fail ? [] : [{ type: "text" as const, text: "finished" }],
          api: model.api, provider: model.provider, model: model.id,
          stopReason: fail ? "error" as const : "stop" as const,
          errorMessage: fail ? "fixture failure" : undefined,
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
    const configFile = join(root, "golden-ratio", "config.json");
    await mkdir(dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ qol: { autoResume: true } }));
    const directory = dirname(fileURLToPath(import.meta.url));
    const resources = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noContextFiles: true,
      additionalExtensionPaths: [join(directory, "index.ts")],
    });
    await resources.reload();
    assert.deepEqual(resources.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, modelRuntime: runtime, model, thinkingLevel: "off",
      settingsManager, resourceLoader: resources, sessionManager: SessionManager.create(root),
    });
    await session.bindExtensions({ mode: "json", onError: (error) => { throw new Error(error.error); } });
    await session.prompt("ship");
    const deadline = Date.now() + 5000;
    while (!session.isIdle || requests.length < 4) {
      if (Date.now() > deadline) throw new Error(`auto-resume did not settle: ${requests.length} requests`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(requests.length, 4, "three failures each resume until the fourth request succeeds");
    for (const request of requests) {
      assert.equal(request.errors, 0, "failed responses stay out of the resumed provider context");
      assert.deepEqual(request.roles, requests[0]!.roles);
    }
    session.dispose();
  } finally {
    await restore();
  }
});
