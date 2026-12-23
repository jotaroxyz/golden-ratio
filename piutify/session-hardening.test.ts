import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  initTheme,
  SessionManager,
  ToolExecutionComponent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  Text,
  visibleWidth,
  type Terminal,
  type TerminalColors,
  type TUI,
} from "@earendil-works/pi-tui";
import { isolateAgentDir } from "../tests/isolate.ts";
import { SETTINGS, type SettingsItem } from "../settings.ts";
import { theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { footerShimmer, SessionService, TerminalCanvas } from "./session-service.ts";
import type { SessionFacts } from "../session-facts.ts";

initTheme("dark");

type Listener = (...args: any[]) => any;
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type RendererResolver = (name: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;

type ServiceInternals = {
  activeTui?: TUI;
  canvasInstance?: TerminalCanvas;
  terminalReady: boolean;
  sessionEpoch: number;
  currentContext?: ExtensionContext;
  previousEditor?: { factory: EditorFactory | undefined };
  readonly editorFactory: EditorFactory;
  config: { cached(): { minimalPrompt: boolean; toolPreviews: boolean }; set(patch: Record<string, boolean>): Promise<void> };
  cost: { sessionId: string; initialized: boolean; count: number; total: number; leaf?: object; seen: WeakSet<object> };
  view: { usageKey?: string; usageBase: string; usageAt: number; usage?: unknown; usageLabel: string; sidebarSignature: string };
  transcriptCost(ctx: ExtensionContext): number;
  queryTerminalColors(theme: Theme): Promise<void>;
  applyEditor(minimalPrompt?: boolean): void;
};

function contextFor(root: string, id: string, sessionManager?: ExtensionContext["sessionManager"], ui?: Record<string, unknown>): ExtensionContext {
  return {
    mode: "non-tui",
    cwd: root,
    sessionManager: sessionManager ?? {
      getSessionId: () => id,
      getSessionName: () => id,
      getSessionFile: () => join(root, `${id}.jsonl`),
      getSessionDir: () => "",
      getLeafId: () => null,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: { theme, notify() {}, ...ui },
  } as unknown as ExtensionContext;
}

async function serviceFixture(t: TestContext) {
  const { root, restore } = await isolateAgentDir("piutify-session-hardening-");
  await mkdir(join(root, "golden-ratio"), { recursive: true });
  await writeFile(join(root, "golden-ratio", "config.json"), JSON.stringify({ piutify: { sidebar: false } }));
  const factListeners = new Map<string, Listener[]>();
  const piListeners = new Map<string, Listener[]>();
  const channelListeners = new Map<string, Listener[]>();
  const identity = { key: "fixture", generation: 1 };
  const facts = {
    on(type: string, listener: Listener) {
      const list = factListeners.get(type) ?? [];
      list.push(listener);
      factListeners.set(type, list);
      return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
    },
    identity: () => identity,
    isCurrent: (value: unknown) => value === identity,
    snapshot: () => ({ tracking: true, working: false, elapsedMs: 0, turns: 0, model: undefined, thinking: "" }),
  } as unknown as SessionFacts;
  let rendererResolver: RendererResolver | undefined;
  const pi = {
    events: {
      on(channel: string, listener: Listener) {
        const list = channelListeners.get(channel) ?? [];
        list.push(listener);
        channelListeners.set(channel, list);
        return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
      },
      emit(channel: string, payload: unknown) {
        for (const listener of [...(channelListeners.get(channel) ?? [])]) listener(payload);
      },
    },
    on(type: string, listener: Listener) {
      const list = piListeners.get(type) ?? [];
      list.push(listener);
      piListeners.set(type, list);
      return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
    },
    registerToolRenderer(resolver: RendererResolver) { rendererResolver = resolver; },
    registerShortcut() {},
    getThinkingLevel: () => "off",
    appendEntry() {},
  } as unknown as ExtensionAPI;
  const service = new SessionService(pi, facts);
  t.after(async () => { await service.dispose(); await restore(); });
  const settings = (): SettingsItem[] => {
    const items: SettingsItem[] = [];
    for (const listener of [...(channelListeners.get(SETTINGS) ?? [])]) listener(items);
    return items;
  };
  const firePi = async (type: string, ...args: unknown[]): Promise<void> => {
    for (const listener of [...(piListeners.get(type) ?? [])]) await listener(...args);
  };
  return { root, service, settings, firePi, resolver: () => rendererResolver! };
}

function usage(total: number) {
  return {
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

test("transcript cost follows the active branch after switching leaves", async (t) => {
  const { root, service } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const manager = SessionManager.inMemory();
  const ctx = contextFor(root, manager.getSessionId(), manager);
  const rootEntry = manager.appendMessage({ role: "user", content: "root", timestamp: Date.now() });
  const first = manager.appendUsage("turn", "test", "model", usage(1.25));
  assert.equal(internals.transcriptCost(ctx), 1.25);
  manager.branch(rootEntry);
  manager.appendUsage("turn", "test", "model", usage(2.5));
  assert.equal(internals.transcriptCost(ctx), 2.5);
  manager.branch(first.id);
  assert.equal(internals.transcriptCost(ctx), 1.25);
});

test("late terminal color replies do not rewrite a newer canvas", async (t) => {
  const { service } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const terminal = { write() {} } as unknown as Terminal;
  const original: TerminalColors = { foreground: { r: 1, g: 2, b: 3 }, background: { r: 4, g: 5, b: 6 } };
  const canvas = new TerminalCanvas(terminal, original);
  let resolveQuery!: (colors: TerminalColors) => void;
  const query = new Promise<TerminalColors>((resolve) => { resolveQuery = resolve; });
  let lateReply: ((colors: TerminalColors) => void) | undefined;
  const tui = {
    queryTerminalColors(options: { onLateReply?: (colors: TerminalColors) => void }) {
      lateReply = options.onLateReply;
      return query;
    },
  } as unknown as TUI;
  internals.activeTui = tui;
  internals.canvasInstance = canvas;
  const pending = internals.queryTerminalColors(theme);
  const later: TerminalColors = { foreground: { r: 9, g: 9, b: 9 }, background: { r: 8, g: 8, b: 8 } };
  internals.sessionEpoch++;
  const nextCanvas = new TerminalCanvas(terminal, original);
  internals.activeTui = {} as TUI;
  internals.canvasInstance = nextCanvas;
  internals.terminalReady = false;
  lateReply!(later);
  resolveQuery(later);
  await pending;
  assert.equal((canvas as unknown as { original: TerminalColors }).original, original);
  assert.equal((nextCanvas as unknown as { original: TerminalColors }).original, original);
  assert.equal(internals.terminalReady, false);
});

test("cleanup restores the host editor before the next non-minimal session", async (t) => {
  const { root, service } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const hostComponent = new Text("host", 0, 0);
  const hostFactory = (() => hostComponent) as unknown as EditorFactory;
  let installed: EditorFactory | undefined = hostFactory;
  const ctx = contextFor(root, "editor-session", undefined, {
    getEditorComponent: () => installed,
    setEditorComponent: (factory?: EditorFactory) => { installed = factory; },
  });
  internals.currentContext = ctx;
  internals.applyEditor(true);
  assert.equal(installed, internals.editorFactory);
  await service.cleanup();
  assert.equal(installed, hostFactory, "cleanup returned the host editor");
  internals.currentContext = ctx;
  await internals.config.set({ minimalPrompt: false });
  internals.applyEditor();
  assert.equal(installed, hostFactory, "the next session does not inherit the minimal editor");
});

test("footer shimmer strips styled input before splitting graphemes", () => {
  const visibleText = "hot plain 界🙂e\u0301";
  const styled = "\x1b[31mhot\x1b[39m \x1b[1mplain\x1b[22m 界🙂e\u0301";
  const rendered = footerShimmer(styled, theme, 0);
  assert.equal(stripTerminalSequences(rendered), visibleText);
  assert.equal(visibleWidth(rendered), visibleWidth(visibleText));
  assert.ok(!rendered.includes("\x1b[31m"));
  assert.notEqual(footerShimmer(styled, theme, 0), footerShimmer(styled, theme, 1));
});

test("session compaction resets accounting for a fresh context of the same session", async (t) => {
  const { root, service, firePi } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const current = contextFor(root, "compact-session");
  const fresh = contextFor(root, "compact-session");
  assert.notEqual(fresh, current);
  internals.currentContext = current;
  internals.cost = { sessionId: "compact-session", initialized: true, count: 1, total: 1, leaf: undefined, seen: new WeakSet() };
  internals.view.usageKey = "cached";
  internals.view.sidebarSignature = "cached";
  await firePi("session_compact", { reason: "manual" }, fresh);
  assert.equal(internals.cost.initialized, false);
  assert.equal(internals.cost.total, 0);
  assert.equal(internals.view.usageKey, undefined);
  assert.equal(internals.view.sidebarSignature, "");
  internals.cost = { sessionId: "compact-session", initialized: true, count: 1, total: 1, leaf: undefined, seen: new WeakSet() };
  await firePi("session_compact", {}, contextFor(root, "other-session"));
  assert.equal(internals.cost.initialized, true, "another session's compaction leaves this accounting alone");
});

test("toggling piutify.previews updates an existing tool component", async (t) => {
  const { service, settings, resolver } = await serviceFixture(t);
  const internals = service as unknown as ServiceInternals;
  const downstream: ToolRenderers = {
    renderShell: "default",
    renderCall: () => new Text("native-call", 0, 0),
    renderResult: () => new Text("native-result", 0, 0),
  };
  const renderers = resolver()("delegate", () => downstream)!;
  const component = new ToolExecutionComponent("delegate", "preview-call", { task: "preview" }, { outputPad: 1 },
    renderers, { requestRender() {} } as unknown as TUI, process.cwd());
  const lines = (): string[] => component.render(120).map(stripTerminalSequences);
  assert.match(lines().join("\n"), /delegate/);
  assert.ok(!lines().join("\n").includes("native-call"));
  let invalidations = 0;
  let renders = 0;
  internals.activeTui = {
    invalidate() { invalidations++; component.invalidate(); },
    requestRender() { renders++; },
  } as unknown as TUI;
  const previews = settings().find((item) => item.id === "piutify.previews")!;
  assert.equal(previews.label, "tool previews on");
  await previews.run!("off", {} as ExtensionCommandContext);
  assert.match(lines().join("\n"), /native-call/);
  assert.ok(!lines().join("\n").includes("delegate"));
  assert.ok(invalidations >= 1 && renders >= 1);
  await previews.run!("on", {} as ExtensionCommandContext);
  assert.match(lines().join("\n"), /delegate/);
  assert.ok(!lines().join("\n").includes("native-call"));
  assert.ok(invalidations >= 2 && renders >= 2);
});
