import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { readConfig, updateConfig } from "../config.ts";
import { contributeSettings } from "../settings.ts";
import { isRecord } from "../util.ts";
import { TerminalCanvas } from "./canvas.ts";
import { installConversationColumn } from "./conversation.ts";
import { installThinCursor, PiutifyEditor } from "./editor.ts";
import { installCompactDock, sidebarWidth } from "./dock.ts";
import { EDITOR_CHILD } from "./native.ts";
import { installThinkingPanels } from "./thinking.ts";
import { installCollapsedToolImages, registerToolReceipts } from "./tools.ts";
import { installUserPrompts } from "./user.ts";
import { SidebarProjects, type SidebarProject } from "./projects.ts";
import { openProjectTerminal } from "./terminal.ts";
import { PiutifySidebar, viewSidebarSession, type SidebarAction } from "./sidebar.ts";
import { createFooter } from "./footer.ts";
import { SessionTracker } from "./tracker.ts";

export { footerLine, footerShimmer } from "./footer.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
interface PiutifyConfig {
  sidebar: boolean;
  centerConversation: boolean;
  conversationWidth: number;
  minimalPrompt: boolean;
  toolPreviews: boolean;
}

const defaults: PiutifyConfig = { sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true };
const validWidth = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function configFrom(value: unknown): PiutifyConfig {
  const stored = isRecord(value) ? value : {};
  return {
    sidebar: typeof stored.sidebar === "boolean" ? stored.sidebar : defaults.sidebar,
    centerConversation: typeof stored.centerConversation === "boolean" ? stored.centerConversation : defaults.centerConversation,
    conversationWidth: validWidth(stored.conversationWidth) ? stored.conversationWidth : defaults.conversationWidth,
    minimalPrompt: typeof stored.minimalPrompt === "boolean" ? stored.minimalPrompt : defaults.minimalPrompt,
    toolPreviews: typeof stored.toolPreviews === "boolean" ? stored.toolPreviews : defaults.toolPreviews,
  };
}

export default function piutify(pi: ExtensionAPI): void {
  let config = { ...defaults };
  let currentContext: ExtensionContext | undefined;
  let renderTheme: Theme;
  let currentModel: ExtensionContext["model"];
  let activeTui: TUI | undefined;
  let canvas: TerminalCanvas | undefined;
  let restoreTerminal: (() => void) | undefined;
  const disposers: (() => void)[] = [];
  let previousEditor: { factory: EditorFactory | undefined } | undefined;
  const projects = new SidebarProjects();
  let sidebar: PiutifySidebar | undefined;
  let sidebarTimer: NodeJS.Timeout | undefined;
  let refreshSidebar: (() => void) | undefined;
  let projectRows: SidebarProject[] = [];
  let projectSignature = "";
  let polling = false;
  let metadataError = false;

  const reportError = (error: unknown) => {
    if (!metadataError && currentContext) currentContext.ui.notify(`piutify: ${String(error)}`, "warning");
    metadataError = true;
  };
  const tracker = new SessionTracker(pi, reportError);
  const unfocusSidebar = () => {
    const editor = activeTui?.children[EDITOR_CHILD];
    if (sidebar?.focused && editor instanceof Container) activeTui?.setFocus(editor.children[0] ?? null);
  };
  const sidebarVisible = () => !!currentContext && config.sidebar && sidebarWidth(activeTui?.terminal.columns ?? 0) > 0;
  const sidebarTooNarrow = () => sidebarWidth(activeTui?.terminal.columns ?? 0) === 0;
  const pollProjects = async () => {
    if (!sidebarVisible() || polling) return;
    polling = true;
    try {
      const rows = await projects.read();
      if (!sidebarVisible()) return;
      const signature = JSON.stringify(rows);
      if (signature !== projectSignature) {
        projectSignature = signature;
        projectRows = rows;
        refreshSidebar?.();
        activeTui?.requestRender();
      }
    } finally { polling = false; }
  };
  const syncSidebar = () => {
    clearInterval(sidebarTimer);
    sidebarTimer = undefined;
    if (!config.sidebar || !currentContext) {
      unfocusSidebar();
    } else {
      refreshSidebar?.();
      void pollProjects().catch(reportError);
      let ticks = 0;
      sidebarTimer = setInterval(() => {
        if (!sidebarVisible()) return;
        if (tracker.working) { refreshSidebar?.(); activeTui?.requestRender(); }
        if (++ticks % 2 === 0) void pollProjects().catch(reportError);
      }, 1000);
      sidebarTimer.unref();
    }
    activeTui?.invalidate();
    activeTui?.requestRender();
  };
  const setSidebar = async (enabled: boolean) => {
    config.sidebar = enabled;
    await updateConfig("piutify", { sidebar: enabled });
    if (currentContext) syncSidebar();
    if (enabled && sidebarTooNarrow()) currentContext?.ui.notify("piutify: sidebar needs at least 100 columns", "warning");
  };

  const setConversation = async (patch: Partial<Pick<PiutifyConfig, "centerConversation" | "conversationWidth">>) => {
    await updateConfig("piutify", patch);
    Object.assign(config, patch);
    activeTui?.invalidate();
    activeTui?.requestRender();
  };
  const setConversationWidth = async (value: string) => {
    const width = Number(value);
    if (!validWidth(width)) throw new Error("conversation width must be a positive whole number of columns");
    await setConversation({ conversationWidth: width });
  };

  // chat components can outlive the extension runtime during replacement.
  const getRenderTheme = () => currentContext ? renderTheme = currentContext.ui.theme : renderTheme;
  const editorFactory: EditorFactory = (tui, theme, keys) =>
    new PiutifyEditor(tui, theme, keys, getRenderTheme);

  const applyEditor = (ctx: ExtensionContext) => {
    const current = ctx.ui.getEditorComponent();
    if (config.minimalPrompt && current !== editorFactory) {
      ctx.ui.setEditorComponent(editorFactory);
      previousEditor = { factory: current };
    } else if (!config.minimalPrompt && previousEditor) {
      if (current === editorFactory) ctx.ui.setEditorComponent(previousEditor.factory);
      previousEditor = undefined;
    }
  };

  const act = async (action: SidebarAction, ctx: ExtensionContext): Promise<void> => {
    switch (action.type) {
      case "model": {
        const models = ctx.scopedModels.length ? ctx.scopedModels.map(({ model }) => model) : ctx.modelRegistry.getAvailable();
        const labels = models.map((model) => `${model.provider}/${model.id}`);
        const choice = await ctx.ui.select("model", labels);
        const selected = models.find((_model, index) => labels[index] === choice);
        if (selected && currentContext === ctx && !await pi.setModel(selected)) ctx.ui.notify("model authentication unavailable", "warning");
        return;
      }
      case "thinking": {
        const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
        const choice = await ctx.ui.select("thinking", [...levels]);
        const level = levels.find((level) => level === choice);
        if (level && currentContext === ctx) pi.setThinkingLevel(level);
        return;
      }
      case "terminal": await openProjectTerminal(action.cwd); return;
      case "project":
      case "session": {
        const target = action.type === "session" ? action.session : action.project;
        const file = target.file;
        if (!file) { ctx.ui.notify("session has no saved messages", "info"); return; }
        const viewedSession = action.type === "session" ? action.session : action.project.sessions.find((session) => session.file === file);
        await viewSidebarSession(ctx, file, () => {
          if (currentContext !== ctx || !viewedSession) return;
          void projects.viewed(viewedSession).then(pollProjects).catch(reportError);
        });
        return;
      }
    }
  };
  const showProjects = async (ctx: ExtensionContext) => {
    const rows = await projects.read();
    if (currentContext !== ctx) return;
    const choice = await ctx.ui.select("projects", rows.map((project) => project.cwd));
    const project = rows.find((project) => project.cwd === choice);
    if (project && currentContext === ctx) await act({ type: "project", project }, ctx);
  };

  const cleanup = async () => {
    tracker.stop();
    clearInterval(sidebarTimer);
    sidebarTimer = undefined;
    unfocusSidebar();
    sidebar?.update(undefined);
    refreshSidebar = undefined;
    if (currentContext) renderTheme = currentContext.ui.theme;
    currentContext = undefined;
    for (const dispose of disposers.splice(0)) dispose();
    activeTui?.invalidate();
    if (restoreTerminal) {
      restoreTerminal();
      process.off("exit", restoreTerminal);
      restoreTerminal = undefined;
    }
    canvas = undefined;
    activeTui = undefined;
    currentModel = undefined;
    previousEditor = undefined;
    await projects.close();
  };
  registerToolReceipts(pi, () => config.toolPreviews);

  contributeSettings(pi, () => [
    {
      id: "piutify.sidebar",
      label: config.sidebar ? `sidebar on${sidebarTooNarrow() ? " · needs 100+ columns" : ""}` : "sidebar off",
      open: () => setSidebar(!config.sidebar),
      run: (args) => setSidebar(args === "on" || (args !== "off" && !config.sidebar)),
    },
    {
      id: "piutify.center",
      label: `center conversation ${config.centerConversation ? "on" : "off"}`,
      open: () => setConversation({ centerConversation: !config.centerConversation }),
      run: (args) => setConversation({ centerConversation: args === "on" || (args !== "off" && !config.centerConversation) }),
    },
    {
      id: "piutify.width",
      label: `conversation width ${config.conversationWidth}`,
      open: async (ctx) => {
        const value = await ctx.ui.input("conversation width", String(config.conversationWidth));
        if (value !== undefined) await setConversationWidth(value);
      },
      run: (args) => setConversationWidth(args),
    },
    {
      id: "piutify.projects", label: "projects",
      open: showProjects, run: (_args, ctx) => showProjects(ctx),
    },
    {
      id: "piutify.prompt",
      label: `minimal prompt ${config.minimalPrompt ? "on" : "off"}`,
      open: async () => {
        config.minimalPrompt = !config.minimalPrompt;
        await updateConfig("piutify", { minimalPrompt: config.minimalPrompt });
        if (currentContext) applyEditor(currentContext);
      },
    },
    {
      id: "piutify.previews",
      label: `tool previews ${config.toolPreviews ? "on" : "off"}`,
      open: async () => {
        config.toolPreviews = !config.toolPreviews;
        await updateConfig("piutify", { toolPreviews: config.toolPreviews });
      },
    },
  ]);

  pi.registerShortcut("ctrl+shift+b", {
    description: "focus piutify sidebar",
    handler: async () => {
      if (!currentContext || !sidebar || activeTui?.hasOverlay()) return;
      if (sidebar.focused) { unfocusSidebar(); return; }
      if (!config.sidebar) await setSidebar(true);
      if (!sidebarVisible()) return;
      activeTui?.setFocus(sidebar);
      activeTui?.requestRender();
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    tracker.start(ctx.sessionManager.getEntries());
    if (ctx.mode !== "tui") {
      await projects.enter(ctx).catch(reportError);
      return;
    }
    currentContext = ctx;
    renderTheme = ctx.ui.theme;
    currentModel = ctx.model;
    try {
      config = configFrom((await readConfig()).piutify);
      await projects.enter(ctx).catch(reportError);
      disposers.push(installCollapsedToolImages(() => config.toolPreviews));
      disposers.push(installThinkingPanels(getRenderTheme));
      disposers.push(installUserPrompts(getRenderTheme, () => currentContext?.sessionManager.getBranch() ?? []));
      ctx.ui.setHeader((tui) => {
        activeTui = tui;
        return { render: () => [], invalidate() {} };
      });
      sidebar = new PiutifySidebar(getRenderTheme, () => activeTui?.terminal.rows ?? 1, () => activeTui?.requestRender(), (action) => {
        if (currentContext && sidebarVisible() && !activeTui?.hasOverlay()) void act(action, currentContext).catch(reportError);
      }, unfocusSidebar);
      ctx.ui.setFooter((tui, theme, footerData) => {
        activeTui = tui;
        return createFooter({
          ctx, tui, theme, footerData, pi, tracker,
          currentModel: () => currentModel,
          isCurrent: () => currentContext === ctx,
          sidebarVisible,
          sidebar: () => sidebar,
          projectRows: () => projectRows,
          projectSignature: () => projectSignature,
          unfocusSidebar,
          canvas: () => canvas,
          restoreTerminal: () => restoreTerminal,
          onRefresh: (refresh) => { refreshSidebar = refresh; },
          disposers,
        });
      });
      const colors = activeTui ? await activeTui.queryTerminalColors({ timeoutMs: 100 }) : {};
      if (activeTui) {
        canvas = new TerminalCanvas(activeTui.terminal, colors);
        const restoreCursor = installThinCursor(activeTui);
        const terminalCanvas = canvas;
        restoreTerminal = () => { restoreCursor(); terminalCanvas.restore(); };
        process.once("exit", restoreTerminal);
      }
      canvas?.apply(ctx.ui.theme);
      applyEditor(ctx);
      if (activeTui) {
        disposers.push(installCompactDock(activeTui, { component: sidebar, enabled: sidebarVisible }));
        for (const component of activeTui.children.slice(0, 2)) {
          disposers.push(installConversationColumn(component, () => config.centerConversation ? config.conversationWidth : undefined));
        }
      }
      syncSidebar();
      ctx.ui.setWorkingVisible(false);
      ctx.ui.setHiddenThinkingLabel("Thought");
    } catch (error) {
      await cleanup();
      ctx.ui.notify(`piutify: ${String(error)}`, "error");
    }
  });

  pi.on("model_select", (event) => {
    currentModel = event.model;
    refreshSidebar?.();
    activeTui?.requestRender();
  });
  pi.on("thinking_level_select", () => { refreshSidebar?.(); activeTui?.requestRender(); });
  pi.on("agent_start", (_event, ctx) => {
    if (!tracker.tracking) return;
    tracker.beginRun();
    void projects.update("running", ctx).catch(reportError);
    refreshSidebar?.();
    activeTui?.requestRender();
  });
  pi.on("turn_start", () => {
    if (!tracker.tracking) return;
    tracker.incrementTurns();
    refreshSidebar?.();
    activeTui?.requestRender();
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") tracker.noteAssistantStop(event.message.stopReason);
  });
  pi.on("session_compact_failed", (event) => { tracker.noteCompactFailed(event.willRetry, event.aborted); });
  pi.on("turn_end", () => { refreshSidebar?.(); activeTui?.requestRender(); });
  pi.on("session_info_changed", (_event, ctx) => { if (tracker.tracking) void projects.enter(ctx).catch(reportError); });
  pi.on("agent_settled", async (event, ctx) => {
    if (!tracker.tracking) return;
    tracker.finishRun();
    await projects.update(tracker.outcome(event.aborted), ctx).catch(reportError);
    refreshSidebar?.();
    await pollProjects().catch(reportError);
    activeTui?.requestRender();
  });
  pi.on("session_shutdown", cleanup);
}
