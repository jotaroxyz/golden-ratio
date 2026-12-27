import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isolateAgentDir } from "../tests/isolate.ts";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, initTheme,
  type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext, type ProviderConfig, type Theme, type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { parsePersona } from "./personas.ts";
import { CHILD_STATE, elapsedTime, Subagents } from "./subagents.ts";
import { subagentDir } from "../paths.ts";
import { SubagentsWindow } from "./window.ts";
import { pickPersona } from "./picker.ts";

const usage = () => ({ input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

async function installChildPersona(root: string, name = "worker", mode = "all"): Promise<void> {
  await mkdir(join(root, "agents"), { recursive: true });
  await writeFile(join(root, "agents", `${name}.md`), `---\nmode: ${mode}\n---\nWORKER`);
}

function subagentHarness(manager: SessionManager, root: string) {
  const pi = {
    getSettings: () => ({}),
    appendEntry: (customType: string, data: unknown) => { manager.appendCustomEntry(customType, data); },
  } as unknown as ExtensionAPI;
  const context = { cwd: root, sessionManager: manager, isProjectTrusted: () => false } as unknown as ExtensionContext;
  return { pi, context };
}

test("real SDK: parallel sessions, prompt-free wake, user pause, reload, and hidden storage", { timeout: 30000 }, async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-test-");
  let active = 0;
  let peak = 0;
  const requests: { id?: string; prompt: string; tools: string[]; users: number; last: string }[] = [];
  let onHold: (() => void) | undefined;
  let onParentAbort: (() => void) | undefined;
  const provider: ProviderConfig = {
    api: "openai-completions", apiKey: "test", baseUrl: "http://unused.invalid",
    models: [{ id: "mock", name: "mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const users = context.messages.filter((message) => message.role === "user");
      const last = users.at(-1);
      const lastText = last?.role === "user" ? typeof last.content === "string" ? last.content : last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") : "";
      requests.push({ id: options?.sessionId, prompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages).map((tool) => tool.name), users: users.length, last: lastText });
      active++;
      peak = Math.max(peak, active);
      let finished = false;
      const finish = (aborted: boolean) => {
        if (finished) return;
        finished = true;
        active--;
        options?.signal?.removeEventListener("abort", abort);
        const callTool = lastText === "tool activity" && context.messages.at(-1)?.role !== "toolResult";
        const failed = lastText === "fail";
        const message: AssistantMessage = {
          role: "assistant", content: aborted ? [] : callTool ? [{ type: "toolCall", id: "activity", name: "bash", arguments: { command: "echo activity" } }] : [{ type: "text", text: `reply ${options?.sessionId}: ${lastText}` }],
          api: model.api, provider: model.provider, model: model.id, stopReason: aborted ? "aborted" : failed ? "error" : callTool ? "toolUse" : "stop", errorMessage: failed ? "fixture request failed" : undefined, usage: usage(), timestamp: Date.now(),
        };
        if (aborted || failed) stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
        else stream.push({ type: "done", reason: callTool ? "toolUse" : "stop", message });
        stream.end(message);
      };
      const abort = () => finish(true);
      options?.signal?.addEventListener("abort", abort, { once: true });
      if (options?.signal?.aborted) abort();
      else if (lastText === "hold") onHold?.();
      else queueMicrotask(() => finish(lastText === "abort response"));
      return stream;
    },
  };
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider("fixture", provider);
  const model = runtime.getModel("fixture", "mock")!;
  const settingsManager = SettingsManager.inMemory({ packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } });
  await mkdir(join(root, "agents"));
  await writeFile(join(root, "agents", "main.md"), "---\nmode: agent\ndescription: SECRET_MAIN_DESCRIPTION\ntools: read bash(echo)\n---\nMAIN_PERSONA");
  await writeFile(join(root, "agents", "worker.md"), "---\nmode: all\ndescription: PUBLIC_WORKER_DESCRIPTION\n---\nWORKER_PERSONA");
  const directory = dirname(fileURLToPath(import.meta.url));
  const resources = new DefaultResourceLoader({
    cwd: root, agentDir: root, settingsManager, noContextFiles: true,
    additionalExtensionPaths: [join(directory, "index.ts"), join(directory, "../settings/index.ts")],
  });
  await resources.reload();
  assert.deepEqual(resources.getExtensions().errors, []);
  const { session: parent } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, model, thinkingLevel: "off", settingsManager, resourceLoader: resources, sessionManager: SessionManager.create(root) });
  const errors: string[] = [];
  await parent.bindExtensions({ mode: "json", onError: (error) => errors.push(error.error) });
  const entries: { customType: string; data?: unknown }[] = [];
  let recordedUsage = 0;
  const pi = {
    getSettings: () => settingsManager.getSettings(),
    appendEntry: (customType: string, data: unknown) => { entries.push({ customType, data }); parent.sessionManager.appendCustomEntry(customType, data); },
    appendUsage: () => { recordedUsage++; },
  } as unknown as ExtensionAPI;
  const context = {
    cwd: root, sessionManager: parent.sessionManager, model, thinkingLevel: "off",
    modelRegistry: { getRegisteredProviderIds: () => ["fixture"], getRegisteredNativeProvider: () => undefined, getRegisteredProviderConfig: () => provider },
    isProjectTrusted: () => false, abort: () => onParentAbort?.(),
  } as unknown as ExtensionContext;
  let agents = new Subagents(pi, () => context);
  try {
    await parent.prompt("catalog");
    assert.match(requests.at(-1)!.prompt, /PUBLIC_WORKER_DESCRIPTION/);
    assert.doesNotMatch(requests.at(-1)!.prompt, /SECRET_MAIN_DESCRIPTION/);
    assert.ok(parent.getAllTools().some((tool) => tool.name === "delegate"));
    assert.ok(parent.resourceLoader.getExtensions().extensions.flatMap((extension) => [...extension.commands.keys()]).includes("gr"));
    await parent.prompt("/persona main");
    await parent.prompt("main tools");
    assert.match(requests.at(-1)!.prompt, /MAIN_PERSONA/);
    assert.deepEqual(new Set(requests.at(-1)!.tools), new Set(["read", "bash"]));
    await parent.prompt("/persona none");
    assert.ok(parent.getActiveToolNames().includes("delegate"));

    const persona = parsePersona("worker", "---\nmode: all\ntools: read bash(echo)\n---\nCHILD_PERSONA");
    const results = await Promise.all([
      agents.delegate({ id: "a", persona: "worker", task: "first a" }, [persona]),
      agents.delegate({ id: "b", persona: "worker", task: "first b" }, [persona]),
    ]);
    assert.equal(peak, 2);
    assert.ok(results.every((result) => result.status === "done"));
    const cancellable = agents.list().find((item) => item.id === "b")!;
    const beforeCancel = requests.length;
    const immediate = new AbortController();
    const cancelledBeforeOpen = agents.delegate({ id: "b", task: "cancel before open" }, [persona], immediate.signal);
    immediate.abort();
    assert.equal((await cancelledBeforeOpen).status, "interrupted");
    assert.equal(requests.length, beforeCancel, "cancelling before the run starts must not request a response");
    assert.equal(cancellable.run, undefined);
    const cancellingHold = new Promise<void>((resolve) => { onHold = resolve; });
    const cancellation = new AbortController();
    const cancelledInFlight = agents.delegate({ id: "b", task: "hold" }, [persona], cancellation.signal);
    await cancellingHold;
    cancellation.abort();
    assert.equal((await cancelledInFlight).status, "interrupted");
    assert.equal(cancellable.error, undefined);
    assert.equal(cancellable.run, undefined);
    assert.equal((await agents.delegate({ id: "b", task: "abort response" }, [persona])).status, "interrupted");
    const failed = await agents.delegate({ id: "b", task: "fail" }, [persona]);
    assert.equal(failed.status, "error");
    assert.equal(failed.output, "fixture request failed");
    assert.equal(cancellable.error, failed.output);
    const promptFailure = t.mock.method(cancellable.session!, "prompt", async () => { throw new Error("fixture prompt failure"); });
    const rejected = await agents.delegate({ id: "b", task: "prompt failure" }, [persona]);
    assert.equal(rejected.status, "error");
    assert.equal(rejected.output, "fixture prompt failure");
    promptFailure.mock.restore();
    assert.equal((await agents.delegate({ id: "b", task: "recover" }, [persona])).status, "done");
    assert.equal(cancellable.error, undefined, "a new run must clear the previous error");
    const childRequest = requests.find((request) => request.id === "a")!;
    assert.match(childRequest.prompt, /CHILD_PERSONA/);
    assert.deepEqual(new Set(childRequest.tools), new Set(["read", "bash"]));
    const child = agents.list().find((item) => item.id === "a")!;
    assert.equal(child.manager.getSessionId(), "a");
    assert.ok(!child.session!.getAllTools().some((tool) => tool.name === "delegate"));
    await assert.rejects(agents.delegate({ id: "a", persona: "other", task: "no" }, [persona]), /already uses/);
    await assert.rejects(agents.delegate({ id: "unknown" }, [persona]), /needs persona/);
    const beforeWake = child.manager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user").length;
    await agents.delegate({ id: "a" }, [persona]);
    assert.equal(requests.at(-1)!.users, beforeWake);
    await agents.delegate({ id: "a", task: "follow-up" }, [persona]);
    assert.equal(requests.at(-1)!.users, beforeWake + 1);
    let sawTool = false;
    let toolStartedAt: number | undefined;
    const unsubscribeTool = child.session!.subscribe((event) => {
      if (event.type !== "tool_execution_start") return;
      sawTool = true;
      toolStartedAt = child.lastToolAt;
      assert.ok(toolStartedAt! >= child.startedAt!);
      assert.equal(child.finishedAt, undefined);
    });
    await agents.delegate({ id: "a", task: "tool activity" }, [persona]);
    unsubscribeTool();
    assert.ok(sawTool, "the fixture should execute a real tool");
    assert.equal(child.lastToolAt, toolStartedAt, "responses must not overwrite the last tool timestamp");
    assert.ok(child.finishedAt! >= child.lastToolAt!);
    const beforeHold = elapsedTime(child);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const holding = new Promise<void>((resolve) => { onHold = resolve; });
    const controller = new AbortController();
    let parentAborted = false;
    onParentAbort = () => { parentAborted = true; };
    const pending = agents.delegate({ id: "a", task: "hold" }, [persona], controller.signal);
    await holding;
    t.mock.timers.tick(3000);
    assert.equal(elapsedTime(child), beforeHold + 3000, "a follow-up should add to the previous runtime");
    await assert.rejects(agents.delegate({ id: "a", task: "duplicate" }, [persona]), /already running/);
    await agents.interrupt(child);
    assert.equal((await pending).status, "paused");
    const pauseEntry = child.manager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === CHILD_STATE);
    const savedPause = pauseEntry?.type === "custom" ? pauseEntry.data : undefined;
    assert.ok(savedPause && typeof savedPause === "object" && "status" in savedPause);
    assert.equal("paused" in savedPause, false, "pause is derived from status, not persisted twice");
    assert.equal(savedPause.status, "paused");
    assert.equal("run" in savedPause, false, "run controls must stay out of saved state");
    const parentIndex = entries.at(-1)!.data;
    assert.ok(parentIndex && typeof parentIndex === "object" && !("status" in parentIndex), "parent branch stores only the child index");
    assert.equal(parentAborted, false, "interrupting a child must not abort the parent conversation");
    const pausedTiming = { elapsedMs: child.elapsedMs, startedAt: child.startedAt, finishedAt: child.finishedAt, lastToolAt: child.lastToolAt };
    assert.ok(pausedTiming.finishedAt! >= pausedTiming.startedAt!);
    t.mock.timers.tick(60_000);
    assert.equal(elapsedTime(child), beforeHold + 3000, "idle time should not increase runtime");
    await assert.rejects(agents.delegate({ id: "a", task: "automatic resume" }, [persona]), /paused by the user/);
    const closingHold = new Promise<void>((resolve) => { onHold = resolve; });
    const closingRun = agents.delegate({ id: "b", task: "hold" }, [persona]);
    await closingHold;
    await agents.close();
    assert.equal((await closingRun).status, "interrupted");
    assert.equal(cancellable.run, undefined);
    assert.equal(cancellable.session, undefined);
    await assert.rejects(agents.delegate({ id: "b" }, [persona]), /closing/);
    agents = new Subagents(pi, () => context);
    agents.restore();
    assert.equal(agents.list().find((item) => item.id === "a")!.status, "paused");
    assert.equal(agents.list().find((item) => item.id === "b")!.status, "interrupted", "restore should reconcile a shutdown from the child transcript");
    await agents.delegate({ id: "b", task: "resume after close" }, [persona]);
    await assert.rejects(agents.delegate({ id: "a" }, [persona]), /paused by the user/);
    let resumed = agents.list().find((item) => item.id === "a")!;
    assert.deepEqual({ elapsedMs: resumed.elapsedMs, startedAt: resumed.startedAt, finishedAt: resumed.finishedAt, lastToolAt: resumed.lastToolAt }, pausedTiming);
    const resumedHolding = new Promise<void>((resolve) => { onHold = resolve; });
    const resumedRun = agents.resume(resumed, "hold");
    await resumedHolding;
    t.mock.timers.tick(2000);
    await agents.interrupt(resumed);
    await resumedRun;
    assert.equal(elapsedTime(resumed), beforeHold + 5000, "manual resume should retain earlier runtime");
    await agents.resume(resumed, "continue manually");
    assert.ok(resumed.startedAt! >= pausedTiming.finishedAt!);
    assert.equal(elapsedTime(resumed), beforeHold + 5000);
    assert.equal(resumed.lastToolAt, toolStartedAt);
    assert.equal(resumed.status, "done");
    await agents.interrupt(resumed);
    assert.equal(resumed.status, "done", "interrupting a finished child is a no-op");
    assert.equal(resumed.run, undefined);
    await agents.close();
    t.mock.timers.tick(60_000);
    const restartContext = { ...context, sessionManager: SessionManager.open(parent.sessionManager.getSessionFile()!) };
    agents = new Subagents(pi, () => restartContext);
    agents.restore();
    resumed = agents.list().find((item) => item.id === "a")!;
    assert.equal(elapsedTime(resumed), beforeHold + 5000, "runtime should survive reopening the parent and child sessions");
    assert.equal(resumed.lastToolAt, toolStartedAt);
    const restoredTime = elapsedTime(resumed);
    agents.restore();
    resumed = agents.list().find((item) => item.id === "a")!;
    assert.equal(elapsedTime(resumed), restoredTime, "restoring twice must not double-count runtime");
    const saved = resumed.manager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === CHILD_STATE);
    assert.ok(saved?.type === "custom");
    resumed.manager.appendCustomEntry(CHILD_STATE, { ...saved.data as object, lastToolAt: undefined, lastActivity: { kind: "response", at: Date.now() } });
    agents.restore();
    resumed = agents.list().find((item) => item.id === "a")!;
    assert.ok(resumed.lastToolAt !== undefined && resumed.lastToolAt <= toolStartedAt!, "older sessions should recover the last tool from their transcript");
    assert.equal(elapsedTime(resumed), restoredTime);
    t.mock.timers.reset();
    const mainSessions = await SessionManager.listAll();
    assert.ok(mainSessions.some((item) => item.id === parent.sessionId));
    assert.ok(!mainSessions.some((item) => item.id === "a" || item.id === "b"));
    assert.equal(recordedUsage, 0, "child usage stays in the child session file; flex scans it there");

    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 2_000_000 });
    initTheme("dark", false);
    const colors = new Set<string>();
    const styles: { color: string; text: string }[] = [];
    const theme = {
      fg: (color: string, text: string) => { colors.add(color); styles.push({ color, text }); return text; },
      bold: (text: string) => text,
    } as Theme;
    const terminal = { rows: 30 };
    let renderRequests = 0;
    const tui = { terminal, requestRender() { renderRequests++; } } as unknown as TUI;
    const keys = {
      matches: (data: string, action: string) => matchesKey(data, action === "tui.select.cancel" ? "escape" : action === "tui.select.up" ? "up" : action === "app.message.copy" ? "ctrl+x" : "down"),
      getKeys: (action: string) => [action === "tui.select.confirm" ? "enter" : "escape"],
    } as unknown as KeybindingsManager;
    const described = parsePersona("writer", "---\ndescription: write clear explanations with concrete examples and complete context\n---\nwrite");
    const pickerContext = {
      mode: "tui",
      ui: { custom: async (factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (value: string | undefined) => void) => Component) => {
        let selected: string | undefined;
        const picker = factory(tui, theme, keys, (value) => { selected = value; });
        for (const width of [20, 48, 100]) {
          const lines = picker.render(width);
          assert.ok(lines.every((line) => visibleWidth(line) <= width), `persona overflow at ${width}`);
          if (width >= 48) {
            assert.ok(lines.some((line) => line.includes("complete context")), "persona description was truncated");
            assert.ok(lines.at(-1)!.includes("select"), "persona controls are outside the border");
          }
        }
        picker.handleInput?.("\r");
        return selected;
      } },
    } as unknown as ExtensionCommandContext;
    assert.equal(await pickPersona(pickerContext, [described], "writer"), "writer");
    const empty = new SubagentsWindow(new Subagents(pi, () => context), tui, theme, keys, () => {}, true);
    const emptyLines = empty.render(100);
    assert.ok(emptyLines.some((line) => line.includes("no subagents")));
    assert.ok(emptyLines[0]?.startsWith("╭─ subagents "));
    assert.ok(emptyLines.at(-1)!.includes("esc close"));
    assert.equal(emptyLines.length, 7);
    empty.dispose();
    const window = new SubagentsWindow(agents, tui, theme, keys, () => {}, true);
    const header = () => {
      const [line] = window.render(100);
      assert.ok(line, "the window should render a header");
      return line;
    };
    for (const rows of [12, 30, 50]) {
      terminal.rows = rows;
      for (const width of [5, 8, 20, 40, 100]) {
        const lines = window.render(width);
        assert.ok(lines.every((line) => visibleWidth(line) <= width), `overflow at ${width}`);
        assert.ok(lines.length <= rows, `height overflow at ${rows}`);
      }
    }
    const frame = window.render(100);
    const [title] = frame;
    assert.ok(title);
    assert.ok(title.startsWith("╭─ subagents "));
    assert.ok(title.includes("last tool:"));
    assert.ok(!title.includes("last response:"));
    assert.ok(!title.includes("done"));
    const originalTiming = { elapsedMs: resumed.elapsedMs, startedAt: resumed.startedAt, finishedAt: resumed.finishedAt, lastToolAt: resumed.lastToolAt, status: resumed.status };
    resumed.elapsedMs = 0;
    resumed.startedAt = Date.now() - 21 * 60_000;
    resumed.finishedAt = undefined;
    resumed.lastToolAt = Date.now() - 20 * 60_000;
    resumed.status = "running";
    assert.ok(header().includes("last tool: 20m ago · 21m"));
    const beforeTick = renderRequests;
    t.mock.timers.tick(2000);
    assert.equal(renderRequests, beforeTick + 2, "the clock should refresh without session events");
    assert.ok(header().includes("last tool: 20m 2s ago · 21m 2s"));
    resumed.status = "done";
    resumed.finishedAt = Date.now();
    t.mock.timers.tick(5000);
    assert.ok(header().includes("last tool: 20m 2s ago · 21m 2s"), "activity age and duration should both freeze when the run finishes");
    for (const width of [20, 40, 100, 140]) {
      assert.ok(window.render(width).every((line) => visibleWidth(line) <= width));
    }
    resumed.elapsedMs = 60_000;
    assert.ok(header().includes("last tool: 20m 2s ago · 22m 2s"), "the header should include runtime from previous runs");
    resumed.elapsedMs = undefined;
    resumed.startedAt = undefined;
    resumed.lastToolAt = undefined;
    assert.ok(header().includes("last tool: — · —"), "older sessions should show unknown activity and runtime");
    Object.assign(resumed, originalTiming);
    assert.ok(frame.at(-1)!.includes("r resume"));
    assert.ok(frame.at(-1)!.includes("esc close"));
    assert.ok(!frame.slice(1, -1).some((line) => line.includes("subagents") || line.includes("esc close")));
    const other = agents.list().find((item) => item.id === "b")!;
    const originalPersona = other.persona;
    other.persona = { ...originalPersona, name: "qa" };
    other.status = "error";
    for (const width of [100, 140]) {
      const [first, second] = window.render(width).slice(1, 3).map((line) => line.split("│")[1]);
      assert.ok(first && second, "both child rows should be rendered");
      assert.ok(first.startsWith(" → ✓ a"), "selected row should shift right for the arrow");
      assert.ok(second.startsWith(" × b"), "unselected row should have one leading space");
      assert.ok(first.endsWith("worker "));
      assert.ok(second.endsWith("qa "), "personas should share a right edge");
    }
    assert.ok(styles.some(({ color, text }) => color === "success" && text === "✓"));
    assert.ok(styles.some(({ color, text }) => color === "error" && text === "×"));
    other.status = "running";
    window.render(100);
    assert.ok(styles.some(({ color, text }) => color === "muted" && text === "●"));
    other.status = "done";
    other.persona = originalPersona;
    window.handleInput("r");
    assert.ok(window.render(100).some((line) => line.includes("resume a")));
    assert.ok(window.render(100).some((line) => line.includes("enter wake")));
    window.handleInput("\x1b");
    window.handleInput("\x1b[B");
    const [firstMoved, secondMoved] = window.render(100).slice(1, 3).map((line) => line.split("│")[1]);
    assert.ok(firstMoved && secondMoved, "both child rows should remain after moving selection");
    assert.ok(firstMoved.startsWith(" ✓ a"));
    assert.ok(secondMoved.startsWith(" → ✓ b"));
    window.handleInput("r");
    assert.ok(window.render(100).some((line) => line.includes("resume b")));
    window.handleInput("\x1b");
    window.dispose();
    const missingAgents = new Subagents(pi, () => context);
    try {
      const missingIndex = context.sessionManager.getBranch().findLast((entry) =>
        entry.type === "custom" && entry.customType === CHILD_STATE && (entry.data as { id?: string }).id === "a");
      assert.ok(missingIndex?.type === "custom");
      const missingFile = (missingIndex.data as { sessionFile: string }).sessionFile;
      await rm(missingFile);
      missingAgents.restore();
      const rehydrated = missingAgents.list().find((item) => item.id === "a")!;
      assert.notEqual(rehydrated.sessionFile, missingFile);
      assert.ok(existsSync(rehydrated.sessionFile));
      const updatedIndex = context.sessionManager.getBranch().findLast((entry) =>
        entry.type === "custom" && entry.customType === CHILD_STATE && (entry.data as { id?: string }).id === "a");
      assert.ok(updatedIndex?.type === "custom");
      assert.equal((updatedIndex.data as { sessionFile: string }).sessionFile, rehydrated.sessionFile);
      const missingRun = await missingAgents.delegate({ id: "a", task: "history after missing" }, [persona]);
      assert.equal(missingRun.status, "done");
      const reopened = new Subagents(pi, () => context);
      reopened.restore();
      const reopenedChild = reopened.list().find((item) => item.id === "a")!;
      assert.equal(reopenedChild.sessionFile, rehydrated.sessionFile);
      assert.ok(reopenedChild.manager.getBranch().some((entry) =>
        entry.type === "message" && entry.message.role === "assistant" && JSON.stringify(entry.message.content).includes("history after missing")));
      await reopened.close();
    } finally {
      await missingAgents.close();
    }
    const collision = { ...resumed, manager: SessionManager.inMemory(root), revision: 0 };
    collision.manager.appendMessage({ role: "user", content: "cached user", timestamp: Date.now() });
    collision.manager.appendMessage({
      role: "assistant", content: [
        { type: "text", text: "cached assistant" },
        { type: "toolCall", id: "0:user", name: "bash", arguments: { command: "echo one" } },
        { type: "toolCall", id: "1:assistant", name: "bash", arguments: { command: "echo two" } },
      ],
      api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", usage: usage(), timestamp: Date.now(),
    });
    for (const toolCallId of ["0:user", "1:assistant"]) collision.manager.appendMessage({
      role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text: "cached tool result" }], isError: false, timestamp: Date.now(),
    });
    const collisionAgents = new Subagents(pi, () => context);
    t.mock.method(collisionAgents, "list", () => [collision]);
    const collisionWindow = new SubagentsWindow(collisionAgents, tui, theme, keys, () => {}, true);
    assert.ok(collisionWindow.render(100).some((line) => line.includes("cached assistant")));
    collision.revision++;
    assert.ok(collisionWindow.render(100).some((line) => line.includes("cached tool result")), "message and tool caches must stay distinct on reuse");
    collisionWindow.dispose();
    const afterDispose = renderRequests;
    t.mock.timers.tick(2000);
    assert.equal(renderRequests, afterDispose, "closing the window should stop its clock");
    t.mock.timers.reset();
    assert.deepEqual([...colors].sort(), ["dim", "error", "muted", "success", "text"]);
    assert.ok(styles.filter(({ color }) => color === "success" || color === "error").every(({ text }) => text === "✓" || text === "×"), "status colors should stay on icons");
    assert.deepEqual(errors, []);
  } finally {
    await agents.close();
    parent.dispose();
    await restore();
  }
});

test("close keeps subscribers and restore notifies them", async () => {
  const root = "/tmp";
  const manager = SessionManager.inMemory(root);
  const { pi, context } = subagentHarness(manager, root);
  const agents = new Subagents(pi, () => context);
  let calls = 0;
  const unsubscribe = agents.subscribe(() => { calls++; });
  await agents.close();
  agents.restore();
  assert.equal(calls, 1);
  unsubscribe();
  agents.restore();
  assert.equal(calls, 1);
});

test("restore tolerates malformed assistant content when recovering last activity", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-malformed-");
  try {
    await installChildPersona(root);
    const parentManager = SessionManager.create(root, join(root, "parent"));
    const parentId = parentManager.getSessionId();
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const childManager = SessionManager.create(root, subagentDir(parentId), { id: "bad", parentSession: parentManager.getSessionFile() });
    const sessionFile = childManager.getSessionFile()!;
    const startedAt = Date.now() - 5000;
    childManager.appendCustomEntry(CHILD_STATE, {
      id: "bad", parentId, persona, sessionFile, status: "done", startedAt, finishedAt: startedAt + 1000,
    });
    childManager.appendMessage({
      role: "assistant", content: "not-an-array", api: "fixture", provider: "fixture", model: "mock",
      stopReason: "stop", usage: usage(), timestamp: startedAt + 1000,
    } as never);
    parentManager.appendCustomEntry(CHILD_STATE, { id: "bad", parentId, persona, sessionFile });
    const { pi, context } = subagentHarness(parentManager, root);
    const agents = new Subagents(pi, () => context);
    agents.restore();
    const child = agents.list().find((item) => item.id === "bad")!;
    assert.equal(child.status, "done");
    assert.equal(child.lastToolAt, undefined);
    assert.equal(child.finishedAt, startedAt + 1000);
    await agents.close();
  } finally {
    await restore();
  }
});

test("restore rejects escaped, symlinked, and corrupt child sessions", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-containment-");
  try {
    await installChildPersona(root);
    const parentManager = SessionManager.create(root, join(root, "parent"));
    const parentId = parentManager.getSessionId();
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const outside = join(root, "outside.jsonl");
    await writeFile(outside, "outside session data");
    const directory = subagentDir(parentId);
    await mkdir(directory, { recursive: true });
    const linked = join(directory, "link_linked.jsonl");
    await symlink(outside, linked);
    const corrupt = join(directory, "corrupt_bad.jsonl");
    await writeFile(corrupt, "not a session\n");
    parentManager.appendCustomEntry(CHILD_STATE, { id: "escaped", parentId, persona, sessionFile: outside });
    parentManager.appendCustomEntry(CHILD_STATE, { id: "relative", parentId, persona, sessionFile: "child.jsonl" });
    parentManager.appendCustomEntry(CHILD_STATE, { id: "linked", parentId, persona, sessionFile: linked });
    parentManager.appendCustomEntry(CHILD_STATE, { id: "bad", parentId, persona, sessionFile: corrupt });
    const { pi, context } = subagentHarness(parentManager, root);
    const agents = new Subagents(pi, () => context);
    try {
      agents.restore();
      const ids = new Set(agents.list().map((item) => item.id));
      assert.ok(!ids.has("escaped"), "session paths outside the child directory must be rejected");
      assert.ok(!ids.has("relative"), "relative session paths must be rejected");
      assert.ok(!ids.has("linked"), "symlinked session files must be rejected");
      assert.equal(await readFile(outside, "utf8"), "outside session data");
      const recovered = agents.list().find((item) => item.id === "bad");
      assert.ok(recovered, "corrupt expected files should be quarantined and recreated");
      assert.notEqual(recovered.sessionFile, corrupt);
      assert.ok(existsSync(recovered.sessionFile));
      assert.ok(existsSync(`${corrupt}.corrupt`));
      assert.ok(recovered.sessionFile.startsWith(directory));
    } finally {
      await agents.close();
    }
  } finally {
    await restore();
  }
});

test("restore freezes paused runs that lack finishedAt", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-paused-");
  try {
    await installChildPersona(root);
    const parentManager = SessionManager.create(root, join(root, "parent"));
    const parentId = parentManager.getSessionId();
    const persona = parsePersona("worker", "---\nmode: all\n---\nWORKER");
    const childManager = SessionManager.create(root, subagentDir(parentId), { id: "paused" });
    const sessionFile = childManager.getSessionFile()!;
    const startedAt = Date.now() - 10_000;
    childManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: startedAt } as never);
    childManager.appendCustomEntry(CHILD_STATE, { id: "paused", parentId, persona, sessionFile, status: "paused", startedAt });
    parentManager.appendCustomEntry(CHILD_STATE, { id: "paused", parentId, persona, sessionFile });
    const { pi, context } = subagentHarness(parentManager, root);
    const agents = new Subagents(pi, () => context);
    agents.restore();
    const child = agents.list().find((item) => item.id === "paused")!;
    assert.equal(child.status, "paused");
    assert.ok(child.finishedAt !== undefined);
    const frozen = elapsedTime(child);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(elapsedTime(child), frozen);
    await agents.close();
  } finally {
    await restore();
  }
});

test("delegate applies per-task and persona model and thinking overrides across restore", { timeout: 30000 }, async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-test-model-");
  const requests: { model: string; sessionId?: string }[] = [];
  const provider: ProviderConfig = {
    api: "openai-completions", apiKey: "test", baseUrl: "http://unused.invalid",
    models: [
      { id: "alpha", name: "alpha", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048 },
      { id: "beta", name: "beta", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2048 },
    ],
    streamSimple(model, _context, options) {
      requests.push({ model: model.id, sessionId: options?.sessionId });
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "reply " + model.id }],
        api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
        usage: usage(), timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    },
  };
  const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider("fixture", provider);
  const parentModel = runtime.getModel("fixture", "beta")!;
  const settingsManager = SettingsManager.inMemory({ packages: [], cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } });
  await mkdir(join(root, "agents"));
  await writeFile(join(root, "agents", "plain.md"), "---\nmode: all\n---\nPLAIN");
  await writeFile(join(root, "agents", "styled.md"), "---\nmode: all\nmodel: fixture/alpha\nthinking: high\n---\nSTYLED");
  const plain = parsePersona("plain", "---\nmode: all\n---\nPLAIN");
  const styled = parsePersona("styled", "---\nmode: all\nmodel: fixture/alpha\nthinking: high\n---\nSTYLED");
  const parentManager = SessionManager.create(root, join(root, "parent"));
  const context = {
    cwd: root, sessionManager: parentManager, model: parentModel, thinkingLevel: "low",
    modelRegistry: {
      runtime,
      getAll: () => [...runtime.getModels("fixture")],
      hasConfiguredAuth: () => true,
      getRegisteredProviderIds: () => ["fixture"],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => provider,
    },
    isProjectTrusted: () => false,
  } as unknown as ExtensionContext;
  const pi = {
    getSettings: () => settingsManager.getSettings(),
    appendEntry: (customType: string, data: unknown) => { parentManager.appendCustomEntry(customType, data); },
    appendUsage: () => {},
  } as unknown as ExtensionAPI;
  let agents = new Subagents(pi, () => context);
  try {
    const inherited = await agents.delegate({ id: "inherited", persona: "plain", task: "inherit" }, [plain, styled]);
    assert.equal(inherited.status, "done");
    const inheritedChild = agents.list().find((item) => item.id === "inherited")!;
    assert.equal(inheritedChild.model, undefined);
    assert.equal(inheritedChild.thinking, undefined);
    assert.equal(inheritedChild.session!.model?.id, "beta");
    assert.equal(inheritedChild.session!.thinkingLevel, "low");

    const personaResult = await agents.delegate({ id: "styled", persona: "styled", task: "persona override" }, [plain, styled]);
    assert.equal(personaResult.status, "done");
    const styledChild = agents.list().find((item) => item.id === "styled")!;
    assert.equal(styledChild.model, "fixture/alpha");
    assert.equal(styledChild.thinking, "high");
    assert.equal(styledChild.session!.model?.id, "alpha");
    assert.equal(styledChild.session!.thinkingLevel, "high");
    assert.equal(requests.at(-1)!.model, "alpha");
    const styledSaved = styledChild.manager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === CHILD_STATE);
    assert.ok(styledSaved?.type === "custom");
    assert.equal((styledSaved.data as { model?: string }).model, "fixture/alpha");
    assert.equal((styledSaved.data as { thinking?: string }).thinking, "high");

    const taskResult = await agents.delegate({ id: "task", persona: "plain", task: "task override", model: "ALPHA", thinking: "high" }, [plain, styled]);
    assert.equal(taskResult.status, "done");
    const taskChild = agents.list().find((item) => item.id === "task")!;
    assert.equal(taskChild.model, "fixture/alpha");
    assert.equal(taskChild.thinking, "high");
    assert.equal(taskChild.session!.model?.id, "alpha");
    assert.equal(taskChild.session!.thinkingLevel, "high");

    const changed = await agents.delegate({ id: "task", task: "switch existing", model: "fixture/beta", thinking: "medium" }, [plain, styled]);
    assert.equal(changed.status, "done");
    assert.equal(taskChild.model, "fixture/beta");
    assert.equal(taskChild.thinking, "medium");
    assert.equal(taskChild.session!.model.id, "beta");
    assert.equal(taskChild.session!.thinkingLevel, "medium");
    assert.equal(requests.at(-1)!.model, "beta");
    const taskSaved = taskChild.manager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === CHILD_STATE);
    assert.ok(taskSaved?.type === "custom");
    assert.equal((taskSaved.data as { model?: string }).model, "fixture/beta");
    assert.equal((taskSaved.data as { thinking?: string }).thinking, "medium");

    await assert.rejects(
      agents.delegate({ id: "bad", persona: "plain", task: "bad", thinking: "loud" }, [plain, styled]),
      /invalid thinking level: loud/,
    );
    await assert.rejects(
      agents.delegate({ id: "bad", persona: "plain", task: "bad", model: "fixture/missing" }, [plain, styled]),
      /unknown model: fixture\/missing/,
    );

    await agents.close();
    agents = new Subagents(pi, () => context);
    agents.restore();
    const restored = agents.list().find((item) => item.id === "task")!;
    assert.equal(restored.model, "fixture/beta");
    assert.equal(restored.thinking, "medium");
    const restoredStyled = agents.list().find((item) => item.id === "styled")!;
    assert.equal(restoredStyled.model, "fixture/alpha");
    assert.equal(restoredStyled.thinking, "high");
    const followUp = await agents.delegate({ id: "task", task: "after restore" }, [plain, styled]);
    assert.equal(followUp.status, "done");
    const reopened = agents.list().find((item) => item.id === "task")!;
    assert.equal(reopened.session!.model?.id, "beta");
    assert.equal(reopened.session!.thinkingLevel, "medium");
    assert.equal(requests.at(-1)!.model, "beta");
    await agents.close();
  } finally {
    await agents.close();
    await restore();
  }
});
