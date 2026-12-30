import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { isolateAgentDir } from "../tests/isolate.ts";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ExtensionContext, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { subagentDir } from "../paths.ts";
import { SidebarProjects } from "../piutify/projects.ts";
import type { PromptPipeline } from "../prompt.ts";
import { parsePersona, type Capabilities } from "./personas.ts";
import { subagentComposition } from "./policy.ts";
import { CHILD_STATE, Subagents } from "./subagents.ts";

const usage = () => ({
  input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const okProvider = (onRequest?: (tools: string[]) => void): ProviderConfig => ({
  api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
  models: [{
    id: "mock", name: "mock", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048,
  }],
  streamSimple(model, context) {
    onRequest?.(getCurrentTools(context.messages).map((tool) => tool.name));
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant", content: [{ type: "text", text: "ok" }],
      api: model.api, provider: model.provider, model: model.id,
      stopReason: "stop", usage: usage(), timestamp: Date.now(),
    };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
    return stream;
  },
});

async function writePersona(root: string, name: string, source: string): Promise<void> {
  await mkdir(join(root, "agents"), { recursive: true });
  await writeFile(join(root, "agents", `${name}.md`), source);
}

function harness(manager: SessionManager, root: string) {
  const notifications: { message: string; type?: string }[] = [];
  const pi = {
    getSettings: () => ({}),
    appendEntry: (customType: string, data: unknown) => { manager.appendCustomEntry(customType, data); },
  } as unknown as ExtensionAPI;
  const context = {
    cwd: root, sessionManager: manager, isProjectTrusted: () => false,
    ui: {
      notify: (message: string, type?: string) => { notifications.push({ message, type }); },
      setStatus: () => {},
    },
  } as unknown as ExtensionContext;
  return { pi, context, notifications };
}

async function realHarness(root: string, provider: ProviderConfig, settings: Record<string, unknown> = {}) {
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider("fixture", provider);
  const model = runtime.getModel("fixture", "mock");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false }, ...settings,
  });
  const parentManager = SessionManager.create(root, root);
  const notifications: { message: string; type?: string }[] = [];
  const context = {
    cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
    modelRegistry: {
      getRegisteredProviderIds: () => ["fixture"],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => provider,
    },
    isProjectTrusted: () => false,
    abort: () => {},
    ui: {
      notify: (message: string, type?: string) => { notifications.push({ message, type }); },
      setStatus: () => {},
    },
  } as unknown as ExtensionContext;
  const pi = {
    getSettings: () => settingsManager.getSettings(),
    appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
  } as unknown as ExtensionAPI;
  return { runtime, model, settingsManager, parentManager, pi, context, notifications };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function bashCommand(command: string): string {
  if (process.platform !== "win32") return command;
  const match = /^export __PI_GR_BASH='([^']+)'; /.exec(command);
  const payload = match?.[1];
  assert.ok(payload);
  return gunzipSync(Buffer.from(payload, "base64")).toString("utf8");
}

function compositionHarness(persona: ReturnType<typeof parsePersona>, capabilities: () => Capabilities | undefined) {
  const handlers = new Map<string, ((event: any) => any)[]>();
  const pi = {
    on: (event: string, handler: (event: any) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => { handlers.set(event, (handlers.get(event) ?? []).filter((entry) => entry !== handler)); };
    },
    registerTool: () => {},
    registerCommand: () => {},
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const pipeline = { setPersona: () => {}, setProfile: () => {} } as unknown as PromptPipeline;
  subagentComposition(persona, capabilities).install(pi, pipeline);
  const handlersFor = handlers.get("tool_call") ?? [];
  assert.equal(handlersFor.length, 1);
  return (toolName: string, input: Record<string, unknown>) =>
    handlersFor[0]!({ type: "tool_call", toolCallId: "call", toolName, input });
}

test("subagent composition enforces live parent and child capabilities and rewrites restricted bash", () => {
  const persona = parsePersona("worker", "---\nmode: all\ntools: read bash\n---\nCHILD");
  let parent: Capabilities | undefined = { tools: ["read", "bash"], bash: ["pwd"] };
  const toolCall = compositionHarness(persona, () => parent);

  assert.match(toolCall("bash", { command: "echo hi" }).reason, /bash command is not allowed: echo/);
  const pwd = { command: "pwd" };
  assert.equal(toolCall("bash", pwd), undefined);
  assert.match(bashCommand(pwd.command), /^PATH=.*; export PATH; pwd$/);

  parent = { tools: ["read"], bash: null };
  assert.match(toolCall("bash", { command: "pwd" }).reason, /tool is not allowed by this persona: bash/);

  parent = { tools: ["read", "bash"], bash: ["echo"] };
  assert.match(toolCall("bash", { command: "pwd" }).reason, /bash command is not allowed: pwd/);
  const echo = { command: "echo ok" };
  assert.equal(toolCall("bash", echo), undefined);
  assert.match(bashCommand(echo.command), /echo ok$/);

  parent = undefined;
  assert.match(toolCall("write", {}).reason, /tool is not allowed by this persona: write/);
  assert.match(toolCall("delegate", {}).reason, /subagents cannot delegate/);

  const throwing = compositionHarness(persona, () => { throw new Error("parent unavailable"); });
  assert.match(throwing("read", {}).reason, /parent capabilities are unavailable: parent unavailable/);
});

test("real child sessions intersect parent tools and apply live parent bash restrictions after open", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-parent-caps-");
  let agents: Subagents | undefined;
  try {
    const requestTools: string[][] = [];
    const fixture = await realHarness(root, okProvider((tools) => requestTools.push(tools)));
    let parent: Capabilities | undefined = { tools: ["read", "bash"], bash: ["pwd"] };
    agents = new Subagents(fixture.pi, () => fixture.context, () => false, () => parent);
    const persona = parsePersona("worker", "---\nmode: all\ntools: read write bash\n---\nCHILD");
    const result = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona]);
    assert.equal(result.status, "done");
    assert.deepEqual(new Set(requestTools.at(-1)), new Set(["read", "bash"]));
    const child = agents.list().find((item) => item.id === "a");
    assert.ok(child?.session);
    const runner = child.session.extensionRunner;

    const blockedEcho = await runner.emitToolCall({
      type: "tool_call", toolCallId: "echo", toolName: "bash", input: { command: "echo hi" },
    } as never);
    assert.match(blockedEcho?.reason ?? "", /bash command is not allowed: echo/);

    const pwd = { command: "pwd" };
    const allowedPwd = await runner.emitToolCall({
      type: "tool_call", toolCallId: "pwd", toolName: "bash", input: pwd,
    } as never);
    assert.equal(allowedPwd, undefined);
    assert.match(bashCommand(pwd.command), /^PATH=.*; export PATH; pwd$/);

    parent = { tools: ["read"], bash: null };
    const blockedTool = await runner.emitToolCall({
      type: "tool_call", toolCallId: "denied", toolName: "bash", input: { command: "pwd" },
    } as never);
    assert.match(blockedTool?.reason ?? "", /tool is not allowed by this persona: bash/);

    parent = { tools: ["read", "bash"], bash: ["echo"] };
    const blocked = await runner.emitToolCall({
      type: "tool_call", toolCallId: "pwd2", toolName: "bash", input: { command: "pwd" },
    } as never);
    assert.match(blocked?.reason ?? "", /bash command is not allowed: pwd/);
    const echo = { command: "echo ok" };
    const allowedEcho = await runner.emitToolCall({
      type: "tool_call", toolCallId: "echo2", toolName: "bash", input: echo,
    } as never);
    assert.equal(allowedEcho, undefined);
    assert.match(bashCommand(echo.command), /echo ok$/);
  } finally {
    await agents?.close();
    await restore();
  }
});

test("delegated children publish shared sidebar rows and clear on pause and shutdown", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-sidebar-child-");
  let agents: Subagents | undefined;
  let sidebar: SidebarProjects | undefined;
  try {
    await writePersona(root, "worker", "---\nmode: all\n---\nWORKER");
    let holdStarted: (() => void) | undefined;
    let holdRelease: (() => void) | undefined;
    const provider: ProviderConfig = {
      api: "openai-completions", apiKey: "fixture", baseUrl: "http://unused.invalid",
      models: [{ id: "mock", name: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048 }],
      streamSimple(model, context, options) {
        const stream = createAssistantMessageEventStream();
        const users = context.messages.filter((message) => message.role === "user");
        const last = users.at(-1);
        const text = last?.role === "user" ? typeof last.content === "string" ? last.content : last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") : "";
        let finished = false;
        const finish = (aborted: boolean) => {
          if (finished) return;
          finished = true;
          options?.signal?.removeEventListener("abort", abort);
          const failed = text === "fail";
          const message: AssistantMessage = {
            role: "assistant", content: aborted ? [] : [{ type: "text", text: "ok" }],
            api: model.api, provider: model.provider, model: model.id,
            stopReason: aborted ? "aborted" : failed ? "error" : "stop",
            errorMessage: failed ? "fixture failure" : undefined,
            usage: usage(), timestamp: Date.now(),
          };
          if (aborted || failed) stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
          else stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        };
        const abort = () => finish(true);
        options?.signal?.addEventListener("abort", abort, { once: true });
        if (options?.signal?.aborted) abort();
        else if (text === "hold") { holdRelease = () => finish(false); holdStarted?.(); }
        else queueMicrotask(() => finish(false));
        return stream;
      },
    };
    const fixture = await realHarness(root, provider);
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    agents = new Subagents(fixture.pi, () => fixture.context);
    sidebar = new SidebarProjects();
    const rows = async () => (await sidebar!.read()).flatMap((project) => project.sessions);
    const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
      const deadline = performance.now() + 5000;
      while (!await check()) {
        assert.ok(performance.now() < deadline, "timed out waiting for sidebar child state");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const hold = () => new Promise<void>((resolve) => { holdStarted = resolve; });

    const first = hold();
    const running = agents.delegate({ id: "a", persona: "worker", task: "hold" }, [persona]);
    await first;
    await waitFor(async () => (await rows()).some((row) => row.name === "a" && row.state === "running"));
    const child = agents.list().find((candidate) => candidate.id === "a")!;
    const row = (await rows()).find((candidate) => candidate.name === "a")!;
    assert.equal(row.cwd, root);
    assert.equal(row.file, child.sessionFile);
    holdRelease!();
    assert.equal((await running).status, "done");
    const done = (await rows()).find((candidate) => candidate.name === "a")!;
    assert.equal(done.state, "done");
    await sidebar.viewed(done);
    assert.ok(!(await rows()).some((candidate) => candidate.name === "a"));

    assert.equal((await agents.delegate({ id: "a", task: "fail" }, [persona])).status, "error");
    const failed = (await rows()).find((candidate) => candidate.name === "a")!;
    assert.equal(failed.state, "failed");
    await sidebar.viewed(failed);

    const secondHold = hold();
    const pausedRun = agents.delegate({ id: "a", task: "hold" }, [persona]);
    await secondHold;
    await waitFor(async () => (await rows()).some((candidate) => candidate.name === "a" && candidate.state === "running"));
    await agents.interrupt(child);
    assert.equal((await pausedRun).status, "paused");
    assert.ok(!(await rows()).some((candidate) => candidate.name === "a"), "pause clears the running row");

    const thirdHold = hold();
    const closingRun = agents.delegate({ id: "b", persona: "worker", task: "hold" }, [persona]);
    await thirdHold;
    await waitFor(async () => (await rows()).some((candidate) => candidate.name === "b" && candidate.state === "running"));
    await agents.close();
    assert.equal((await closingRun).status, "interrupted");
    assert.ok(!(await rows()).some((candidate) => candidate.name === "b"), "shutdown clears the running row");
  } finally {
    await agents?.close();
    await sidebar?.close();
    await restore();
  }
});

test("sidebar publication failures cannot fail delegated runs", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-sidebar-hook-");
  let agents: Subagents | undefined;
  try {
    await mkdir(join(root, "golden-ratio"), { recursive: true });
    await writeFile(join(root, "golden-ratio", "piutify"), "not a directory");
    await writePersona(root, "worker", "---\nmode: all\n---\nWORKER");
    const fixture = await realHarness(root, okProvider());
    agents = new Subagents(fixture.pi, () => fixture.context);
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const result = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona]);
    assert.equal(result.status, "done");
  } finally {
    await agents?.close();
    await restore();
  }
});

async function childIndexFixture(root: string, persona: ReturnType<typeof parsePersona>, id = "a") {
  const parentManager = SessionManager.create(root, join(root, "parent"));
  const parentId = parentManager.getSessionId();
  const childManager = SessionManager.create(root, subagentDir(parentId), { id, parentSession: parentManager.getSessionFile() });
  const sessionFile = childManager.getSessionFile()!;
  childManager.appendCustomEntry(CHILD_STATE, {
    id, parentId, persona, sessionFile, status: "done", startedAt: Date.now() - 1000, finishedAt: Date.now(),
  });
  parentManager.appendCustomEntry(CHILD_STATE, { id, parentId, persona, sessionFile });
  return { parentManager, parentId, childManager, sessionFile };
}

function addChildIndex(root: string, parentManager: SessionManager, persona: ReturnType<typeof parsePersona>, id: string) {
  const parentId = parentManager.getSessionId();
  const childManager = SessionManager.create(root, subagentDir(parentId), { id, parentSession: parentManager.getSessionFile() });
  const sessionFile = childManager.getSessionFile()!;
  childManager.appendCustomEntry(CHILD_STATE, {
    id, parentId, persona, sessionFile, status: "done", startedAt: Date.now() - 1000, finishedAt: Date.now(),
  });
  parentManager.appendCustomEntry(CHILD_STATE, { id, parentId, persona, sessionFile });
  return { childManager, sessionFile };
}

test("restore adopts edited child personas and disposes stale sessions", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-persona-edit-");
  let agents: Subagents | undefined;
  try {
    const oldSource = "---\nmode: subagent\ndescription: OLD_DESC\ntools: read bash(echo)\n---\nOLD_PROMPT";
    const newSource = "---\nmode: all\ndescription: NEW_DESC\ntools: read bash(echo pwd)\n---\nNEW_PROMPT";
    await writePersona(root, "worker", oldSource);
    const oldPersona = parsePersona("worker", oldSource);
    const fixture = await childIndexFixture(root, oldPersona);
    const { pi, context } = harness(fixture.parentManager, root);
    agents = new Subagents(pi, () => context);
    agents.restore();
    const child = agents.list().find((item) => item.id === "a");
    assert.ok(child);
    let disposed = 0;
    child.session = {
      extensionRunner: { hasHandlers: () => false },
      dispose: () => { disposed++; },
    } as unknown as AgentSession;

    await writePersona(root, "worker", newSource);
    agents.restore();
    const updated = agents.list().find((item) => item.id === "a");
    assert.ok(updated);
    assert.equal(disposed, 1, "stale child session should be disposed when the persona changes");
    assert.equal(updated.session, undefined);
    assert.equal(updated.persona.mode, "all");
    assert.equal(updated.persona.description, "NEW_DESC");
    assert.equal(updated.persona.prompt, "NEW_PROMPT");
    assert.deepEqual(updated.persona.tools, ["read", "bash"]);
    assert.deepEqual(updated.persona.bash, ["echo", "pwd"]);
    const index = fixture.parentManager.getBranch().findLast((entry) =>
      entry.type === "custom" && entry.customType === CHILD_STATE && (entry.data as { id?: string }).id === "a");
    assert.ok(index?.type === "custom");
    const saved = index.data as { persona: { prompt: string; description: string } };
    assert.equal(saved.persona.prompt, "NEW_PROMPT");
    assert.equal(saved.persona.description, "NEW_DESC");
  } finally {
    await agents?.close();
    await restore();
  }
});

test("restore fails closed for revoked personas and missing catalogs", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-persona-revoke-");
  let agents: Subagents | undefined;
  try {
    const source = "---\nmode: all\ndescription: WORKER_DESC\n---\nWORKER_PROMPT";
    await writePersona(root, "worker", source);
    const persona = parsePersona("worker", source);
    const fixture = await childIndexFixture(root, persona);
    const { pi, context, notifications } = harness(fixture.parentManager, root);
    agents = new Subagents(pi, () => context);
    agents.restore();
    const original = agents.list().find((item) => item.id === "a");
    assert.ok(original);
    let disposed = 0;
    original.session = {
      extensionRunner: { hasHandlers: () => false },
      dispose: () => { disposed++; },
    } as unknown as AgentSession;

    await rm(join(root, "agents", "worker.md"));
    agents.restore();
    assert.equal(agents.list().length, 0, "a revoked persona must not restore from the stale stored record");
    assert.equal(disposed, 1);
    assert.ok(notifications.some(({ message, type }) => type === "warning" && /unavailable: worker/.test(message)));
    await assert.rejects(agents.resume(original, "again"), /unavailable: worker/);
    const afterResume = notifications.length;

    await rm(join(root, "agents"), { recursive: true, force: true });
    agents.restore();
    assert.equal(agents.list().length, 0);
    assert.ok(notifications.some(({ message, type }) => type === "warning" && /catalog unavailable/.test(message)));
    await assert.rejects(agents.resume(original, "again"), /catalog unavailable/);
    assert.ok(notifications.length > afterResume);
  } finally {
    await agents?.close();
    await restore();
  }
});

test("restore commits and retires revoked running children even when another child read fails transiently", async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-restore-transient-commit-");
  let agents: Subagents | undefined;
  try {
    const alphaSource = "---\nmode: all\n---\nALPHA";
    const betaOld = "---\nmode: all\ndescription: BETA_OLD\n---\nOLD";
    const betaNew = "---\nmode: all\ndescription: BETA_NEW\n---\nNEW";
    const gammaSource = "---\nmode: all\n---\nGAMMA";
    await writePersona(root, "alpha", alphaSource);
    await writePersona(root, "beta", betaOld);
    await writePersona(root, "gamma", gammaSource);
    const parentManager = SessionManager.create(root, join(root, "parent"));
    addChildIndex(root, parentManager, parsePersona("alpha", alphaSource), "a");
    addChildIndex(root, parentManager, parsePersona("beta", betaOld), "b");
    addChildIndex(root, parentManager, parsePersona("gamma", gammaSource), "c");
    const { pi, context, notifications } = harness(parentManager, root);
    agents = new Subagents(pi, () => context);
    agents.restore();
    assert.deepEqual(agents.list().map((child) => child.id), ["a", "b", "c"]);
    const runningA = agents.list().find((child) => child.id === "a")!;
    let canceled = 0;
    let disposed = 0;
    runningA.session = {
      extensionRunner: { hasHandlers: () => false },
      dispose: () => { disposed++; },
    } as unknown as AgentSession;
    runningA.run = {
      cancel: async () => { canceled++; },
      result: Promise.resolve({ id: "a", persona: "alpha", status: "interrupted", output: "", sessionFile: runningA.sessionFile }),
    };

    await rm(join(root, "agents", "alpha.md"));
    await writePersona(root, "beta", betaNew);
    const denied = t.mock.method(SessionManager, "open", () => {
      const error = new Error("permission denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    });
    assert.throws(() => agents!.restore(), /permission denied/);
    denied.mock.restore();

    assert.equal(canceled, 1, "the revoked running child must be canceled before the transient error is rethrown");
    assert.equal(disposed, 1, "the revoked running child session must be disposed before the transient error is rethrown");
    const remaining = agents.list();
    assert.deepEqual(remaining.map((child) => child.id), ["b", "c"], "state must commit with A retired, B kept, and C still processed");
    assert.equal(remaining.find((child) => child.id === "b")?.persona.description, "BETA_NEW");
    assert.ok(notifications.some(({ message, type }) => type === "warning" && /unavailable: alpha/.test(message)));
    assert.ok(notifications.some(({ message, type }) => type === "warning" && /subagent b session read failed: permission denied/.test(message)));
  } finally {
    await agents?.close();
    await restore();
  }
});

test("restore cancels a running child when its persona is edited and drops it when revoked", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-running-persona-");
  let agents: Subagents | undefined;
  try {
    const oldSource = "---\nmode: subagent\ndescription: OLD_DESC\ntools: read bash(echo)\n---\nOLD_PROMPT";
    const newSource = "---\nmode: all\ndescription: NEW_DESC\ntools: read bash(echo pwd)\n---\nNEW_PROMPT";
    await writePersona(root, "worker", oldSource);
    const fixture = await childIndexFixture(root, parsePersona("worker", oldSource));
    const { pi, context } = harness(fixture.parentManager, root);
    agents = new Subagents(pi, () => context);
    agents.restore();
    const original = agents.list().find((child) => child.id === "a")!;
    let canceled = 0;
    let disposed = 0;
    original.session = {
      extensionRunner: { hasHandlers: () => false },
      dispose: () => { disposed++; },
    } as unknown as AgentSession;
    original.run = {
      cancel: async () => { canceled++; },
      result: Promise.resolve({ id: "a", persona: "worker", status: "interrupted", output: "", sessionFile: original.sessionFile }),
    };

    await writePersona(root, "worker", newSource);
    agents.restore();
    assert.equal(canceled, 1, "editing a running child persona must cancel its old run");
    assert.equal(disposed, 1, "editing a running child persona must dispose its stale session");
    const updated = agents.list().find((child) => child.id === "a");
    assert.ok(updated);
    assert.notEqual(updated, original, "the stale running child must not be reused with its old guard closure");
    assert.equal(updated.persona.mode, "all");
    assert.equal(updated.persona.description, "NEW_DESC");
    assert.equal(updated.persona.prompt, "NEW_PROMPT");
    assert.deepEqual(updated.persona.tools, ["read", "bash"]);
    assert.deepEqual(updated.persona.bash, ["echo", "pwd"]);
    assert.equal(updated.session, undefined);
    assert.equal(updated.manager, original.manager, "the replacement child keeps the one session manager");

    let revokedCanceled = 0;
    let revokedDisposed = 0;
    updated.session = {
      extensionRunner: { hasHandlers: () => false },
      dispose: () => { revokedDisposed++; },
    } as unknown as AgentSession;
    updated.run = {
      cancel: async () => { revokedCanceled++; },
      result: Promise.resolve({ id: "a", persona: "worker", status: "interrupted", output: "", sessionFile: updated.sessionFile }),
    };
    await rm(join(root, "agents", "worker.md"));
    agents.restore();
    assert.equal(revokedCanceled, 1, "revoking a running child persona must cancel its run");
    assert.equal(revokedDisposed, 1, "revoking a running child persona must dispose its session");
    assert.equal(agents.list().length, 0, "a revoked running child must not stay attached with a stale guard");
  } finally {
    await agents?.close();
    await restore();
  }
});

test("transient child session read errors propagate without quarantine while parse corruption recovers", async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-transient-");
  let agents: Subagents | undefined;
  let recoveredAgents: Subagents | undefined;
  try {
    const source = "---\nmode: all\n---\nWORKER_PROMPT";
    await writePersona(root, "worker", source);
    const persona = parsePersona("worker", source);
    const fixture = await childIndexFixture(root, persona);
    const { pi, context, notifications } = harness(fixture.parentManager, root);
    const setup = new Subagents(pi, () => context);
    setup.restore();
    const created = setup.list().find((item) => item.id === "a");
    assert.ok(created);
    const sessionFile = created.sessionFile;
    assert.ok(existsSync(sessionFile));
    await setup.close();

    agents = new Subagents(pi, () => context);
    const denied = t.mock.method(SessionManager, "open", () => {
      const error = new Error("permission denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    });
    assert.throws(() => agents!.restore(), /permission denied/);
    assert.ok(existsSync(sessionFile), "transient read errors must not quarantine the session file");
    assert.ok(!existsSync(`${sessionFile}.corrupt`));
    assert.ok(notifications.some(({ message, type }) => type === "warning" && /session read failed/.test(message)));
    denied.mock.restore();

    await writeFile(sessionFile, "not a session\n");
    recoveredAgents = new Subagents(pi, () => context);
    recoveredAgents.restore();
    const recovered = recoveredAgents.list().find((item) => item.id === "a");
    assert.ok(recovered, "parse corruption should still quarantine and recreate");
    assert.notEqual(recovered.sessionFile, sessionFile);
    assert.ok(existsSync(recovered.sessionFile));
    assert.ok(existsSync(`${sessionFile}.corrupt`));
  } finally {
    await agents?.close();
    await recoveredAgents?.close();
    await restore();
  }
});

test("child extension errors are surfaced sanitized and cleared on the next run", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-extension-errors-");
  let agents: Subagents | undefined;
  try {
    await mkdir(join(root, "err-package", "extensions"), { recursive: true });
    await writeFile(join(root, "err-package", "extensions", "boom.ts"), [
      "export default function boom(pi: any) {",
      '  pi.on("session_start", () => { throw new Error("EXTENSION_BOOM\\n\\u001b[31mred"); });',
      "}",
    ].join("\n"));
    await writeFile(join(root, "err-package", "package.json"), JSON.stringify({
      name: "err-package", pi: { extensions: ["./extensions/boom.ts"] },
    }));
    const fixture = await realHarness(root, okProvider(), { packages: [join(root, "err-package")] });
    agents = new Subagents(fixture.pi, () => fixture.context);
    const persona = parsePersona("worker", "---\nmode: all\ntools: read\n---\nCHILD");
    const first = await agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona]);
    assert.equal(first.status, "done");
    const errors = first.extensionErrors ?? [];
    assert.equal(errors.length, 1);
    const error = errors[0] ?? "";
    assert.match(error, /EXTENSION_BOOM red/);
    assert.ok(![...error].some((character) => {
      const code = character.charCodeAt(0);
      return code === 0x1b || code <= 0x08;
    }));
    assert.match(first.output, /extension error: EXTENSION_BOOM red/);
    assert.ok(!first.output.includes("\u001b"));
    assert.ok(fixture.notifications.some(({ message, type }) =>
      type === "warning" && /subagent a extension error: EXTENSION_BOOM red/.test(message) && !message.includes("\n")));
    const child = agents.list().find((item) => item.id === "a");
    assert.match(child?.error ?? "", /EXTENSION_BOOM red/);

    const second = await agents.delegate({ id: "a", task: "again" }, [persona]);
    assert.equal(second.status, "done");
    assert.equal(second.extensionErrors, undefined);
    assert.equal(second.output, "ok");
    assert.equal(child?.error, undefined);
  } finally {
    await agents?.close();
    await restore();
  }
});

test("abort during delayed fallback runtime creation skips the request and closes promptly", { timeout: 30000 }, async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-abort-runtime-");
  let agents: Subagents | undefined;
  try {
    await writePersona(root, "worker", "---\nmode: all\n---\nWORKER");
    const fixture = harness(SessionManager.create(root, root), root);
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    let disposed = 0;
    (runtime as unknown as { dispose: () => void }).dispose = () => { disposed++; };
    let release!: (value: ModelRuntime) => void;
    const delayed = new Promise<ModelRuntime>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const create = t.mock.method(ModelRuntime, "create", () => { entered(); return delayed; });
    agents = new Subagents(fixture.pi, () => fixture.context);
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const controller = new AbortController();
    const pending = agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona], controller.signal);
    await started;
    controller.abort();
    const result = await pending;
    assert.equal(result.status, "interrupted");
    assert.equal(result.output, "");
    await withTimeout(agents.close(), 500);
    create.mock.restore();
    release(runtime);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const internals = agents as unknown as {
      fallbackRuntime?: ModelRuntime;
      runtimePromise?: Promise<ModelRuntime>;
      providers: Map<string, unknown>;
      authKeys: Map<string, string>;
    };
    assert.equal(internals.fallbackRuntime, undefined, "a late runtime must not repopulate fallbackRuntime after close");
    assert.equal(internals.runtimePromise, undefined, "close must leave runtimePromise cleared");
    assert.equal(internals.providers.size, 0, "a late runtime must not repopulate providers after close");
    assert.equal(internals.authKeys.size, 0, "a late runtime must not repopulate authKeys after close");
    assert.equal(disposed, 1, "a late runtime must be disposed instead of cached");
  } finally {
    await agents?.close();
    await restore();
  }
});

test("abort during delayed fallback runtime sync avoids prompting and closes promptly", { timeout: 30000 }, async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-abort-sync-");
  let agents: Subagents | undefined;
  try {
    await writePersona(root, "worker", "---\nmode: all\n---\nWORKER");
    let streamCalls = 0;
    const provider = okProvider(() => { streamCalls++; });
    const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerProvider("fixture", provider);
    const model = runtime.getModel("fixture", "mock");
    assert.ok(model);
    const parentManager = SessionManager.create(root, root);
    let syncEntered!: () => void;
    const syncStarted = new Promise<void>((resolve) => { syncEntered = resolve; });
    let releaseAuth!: (value: unknown) => void;
    const pendingAuth = new Promise<unknown>((resolve) => { releaseAuth = resolve; });
    let authCalls = 0;
    const context = {
      cwd: root, sessionManager: parentManager, model, thinkingLevel: "off",
      modelRegistry: {
        getRegisteredProviderIds: () => ["fixture"],
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => provider,
        getProviderAuthStatus: () => ({ configured: true }),
        getProviderAuth: () => {
          authCalls++;
          if (authCalls === 1) { syncEntered(); return pendingAuth; }
          return Promise.resolve({ auth: { apiKey: "fresh-key" } });
        },
      },
      isProjectTrusted: () => false,
      abort: () => {},
      ui: { notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext;
    const pi = {
      getSettings: () => SettingsManager.inMemory({ packages: [], cacheWarming: "off" }).getSettings(),
      appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
    } as unknown as ExtensionAPI;
    agents = new Subagents(pi, () => context);
    const setKey = t.mock.method(ModelRuntime.prototype, "setRuntimeApiKey");
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const controller = new AbortController();
    const pending = agents.delegate({ id: "a", persona: "worker", task: "ping" }, [persona], controller.signal);
    await syncStarted;
    controller.abort();
    const result = await pending;
    assert.equal(result.status, "interrupted");
    assert.equal(streamCalls, 0, "aborting during runtime sync must not start a model request");
    const runtimeTail = (agents as unknown as { runtimeTail?: Promise<unknown> }).runtimeTail;
    await withTimeout(agents.close(), 500);
    releaseAuth({ auth: { apiKey: "late-key" } });
    await runtimeTail;
    const internals = agents as unknown as {
      fallbackRuntime?: ModelRuntime;
      runtimePromise?: Promise<ModelRuntime>;
      providers: Map<string, unknown>;
      authKeys: Map<string, string>;
    };
    assert.equal(internals.fallbackRuntime, undefined, "a late sync must not repopulate fallbackRuntime after close");
    assert.equal(internals.providers.size, 0, "a late sync must not repopulate providers after close");
    assert.equal(internals.authKeys.size, 0, "a late sync must not repopulate authKeys after close");
    assert.equal(setKey.mock.calls.length, 0, "a late sync must not set keys after close");

    agents.restore();
    const second = await agents.delegate({ id: "b", persona: "worker", task: "ping" }, [persona]);
    assert.equal(second.status, "done");
    assert.ok(internals.fallbackRuntime, "restore must allow a fresh fallback runtime");
    assert.equal(internals.authKeys.get("fixture"), "fresh-key", "the fresh runtime must receive provider keys");
    assert.ok(internals.providers.has("fixture"), "the fresh runtime must register providers");
    const appliedKeys = setKey.mock.calls.map((call) => call.arguments[1]);
    assert.deepEqual(appliedKeys, ["fresh-key"], "only the fresh runtime may receive the current key");
    const freshRuntime = (agents as unknown as { fallbackRuntime?: ModelRuntime }).fallbackRuntime;
    assert.equal(freshRuntime?.getProviderAuthStatus("fixture").source, "runtime");
    setKey.mock.restore();
  } finally {
    await agents?.close();
    await restore();
  }
});
