import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { readConfig, updateConfig } from "../config.ts";
import { contributeSettings } from "../settings.ts";
import { TerminalCanvas } from "./canvas.ts";
import { installConversationColumn } from "./conversation.ts";
import { installThinCursor, PiutifyEditor } from "./editor.ts";
import { installCompactDock, sidebarWidth } from "./dock.ts";
import { EDITOR_CHILD } from "./native.ts";
import { installThinkingPanels } from "./thinking.ts";
import { installCollapsedToolImages, registerToolReceipts } from "./tools.ts";
import { installUserPrompts } from "./user.ts";
import { SidebarProjects, type SidebarProject } from "./projects.ts";
import { METRICS_ENTRY, sessionMetrics } from "./metrics.ts";
import { openProjectTerminal } from "./terminal.ts";
import { directoryLabel, PiutifySidebar, sidebarContext, sidebarCost, viewSidebarSession, type SidebarAction } from "./sidebar.ts";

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
  const stored = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    sidebar: typeof stored.sidebar === "boolean" ? stored.sidebar : defaults.sidebar,
    centerConversation: typeof stored.centerConversation === "boolean" ? stored.centerConversation : defaults.centerConversation,
    conversationWidth: validWidth(stored.conversationWidth) ? stored.conversationWidth : defaults.conversationWidth,
    minimalPrompt: typeof stored.minimalPrompt === "boolean" ? stored.minimalPrompt : defaults.minimalPrompt,
    toolPreviews: typeof stored.toolPreviews === "boolean" ? stored.toolPreviews : defaults.toolPreviews,
  };
}

export function footerLine(left: string, right: string, width: number): string[] {
  width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  if (!width) return [];
  const singleLine = (text: string) => text.replace(/[\r\n\t\u2028\u2029]+/g, " ");
  const rightText = truncateToWidth(singleLine(right), width, "…");
  const leftText = truncateToWidth(singleLine(left), Math.max(0, width - visibleWidth(rightText) - 2), "…");
  if (!visibleWidth(leftText)) return [rightText];
  return [leftText + " ".repeat(width - visibleWidth(leftText) - visibleWidth(rightText)) + rightText];
}

const FOOTER_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const shimmerColors = ["thinkingHigh", "accent", "muted", "dim"] as const;

export function footerShimmer(text: string, theme: Theme, frame: number): string {
  const cells = Array.from(FOOTER_SEGMENTER.segment(text), ({ segment }) => segment);
  if (!cells.length) return "";
  const center = frame % cells.length;
  let output = "";
  for (let start = 0; start < cells.length;) {
    const distance = Math.abs(start - center);
    const color = shimmerColors[Math.min(distance, shimmerColors.length - 1)]!;
    let end = start + 1;
    while (end < cells.length && shimmerColors[Math.min(Math.abs(end - center), shimmerColors.length - 1)] === color) end++;
    output += theme.fg(color, cells.slice(start, end).join(""));
    start = end;
  }
  return output;
}

function contextLabel(ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage();
  const tokens = usage?.tokens;
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
  const amount = typeof tokens === "number" && Number.isFinite(tokens) ? Math.round(tokens).toLocaleString("en-US") : "?";
  const limit = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.round(contextWindow).toLocaleString("en-US") : "";
  return limit ? `${amount}/${limit} ctx` : amount === "?" ? "" : `${amount} ctx`;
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
  let tracking = false;
  let runStarted: number | undefined;
  let elapsed = 0;
  let turns = 0;
  let failed = false;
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
        if (runStarted !== undefined) { refreshSidebar?.(); activeTui?.requestRender(); }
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

  const finishRun = () => {
    if (runStarted === undefined) return;
    elapsed += Math.max(0, Date.now() - runStarted);
    runStarted = undefined;
    try { pi.appendEntry(METRICS_ENTRY, { elapsed, turns }); }
    catch (error) { reportError(error); }
  };
  const cleanup = async () => {
    finishRun();
    clearInterval(sidebarTimer);
    sidebarTimer = undefined;
    tracking = false;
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
    tracking = true;
    ({ elapsed, turns } = sessionMetrics(ctx.sessionManager.getEntries()));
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
        const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
        let usageKey: string | undefined;
        let usageLabel = "";
        let sidebarUsageKey: string | undefined;
        let sidebarUsage = "";
        let sidebarSignature = "";
        refreshSidebar = () => {
          if (!sidebarVisible()) return;
          const key = `${ctx.sessionManager.getLeafId()}:${currentModel?.provider}/${currentModel?.id}`;
          if (key !== sidebarUsageKey) {
            sidebarUsageKey = key;
            sidebarUsage = sidebarContext(ctx, sidebarCost(ctx.sessionManager.getEntries()));
          }
          const data = {
            cwd: ctx.cwd, elapsed: elapsed + (runStarted === undefined ? 0 : Math.max(0, Date.now() - runStarted)), working: runStarted !== undefined, turns,
            model: currentModel?.name ?? currentModel?.id ?? "no model", thinking: pi.getThinkingLevel(), context: sidebarUsage,
            statuses: [...footerData.getExtensionStatuses().values()].filter(Boolean).join(" · "), projects: projectRows,
          };
          const signature = JSON.stringify([data.working, Math.floor(data.elapsed / 1000), data.turns, data.model, data.thinking, data.context, data.statuses, projectSignature]);
          if (signature === sidebarSignature) return;
          sidebarSignature = signature;
          sidebar?.update(data);
        };
        let shimmerFrame = 0;
        const shimmer = setInterval(() => {
          if (!currentContext || ctx.isIdle()) return;
          if (sidebarVisible()) { sidebar?.animate(); return; }
          shimmerFrame++;
          tui.requestRender();
        }, 80);
        shimmer.unref();
        let dispose = () => { clearInterval(shimmer); unsubscribe(); };
        const stop = () => { dispose(); dispose = () => {}; };
        disposers.push(stop);
        return {
          dispose: stop,
          invalidate() {
            canvas?.apply(theme);
          },
          render(width: number): string[] {
            if (!currentContext) return [];
            // pi reapplies its saved cursor setting after session_start during /reload.
            if (restoreTerminal && !tui.getShowHardwareCursor()) tui.setShowHardwareCursor(true);
            if (sidebarVisible()) { refreshSidebar?.(); return []; }
            unfocusSidebar();
            const statuses = [...footerData.getExtensionStatuses().values()].filter(Boolean).join(" · ");
            const level = pi.getThinkingLevel();
            const model = currentModel?.name ?? currentModel?.id ?? "no model";
            const key = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId()}:${currentModel?.provider}/${currentModel?.id}`;
            if (key !== usageKey) {
              usageKey = key;
              usageLabel = contextLabel(ctx);
            }
            const directory = directoryLabel(ctx.cwd);
            const left = [directory, footerData.getGitBranch(), statuses].filter(Boolean).join(" · ");
            const right = [model, level === "off" ? "" : level, usageLabel].filter(Boolean).join(" · ");
            const lines = footerLine(left, right, width);
            return lines.map((line) => ctx.isIdle() ? theme.fg("dim", line) : footerShimmer(line, theme, shimmerFrame));
          },
        };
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
    if (!tracking) return;
    if (runStarted === undefined) { runStarted = Date.now(); failed = false; }
    void projects.update("running", ctx).catch(reportError);
    refreshSidebar?.();
    activeTui?.requestRender();
  });
  pi.on("turn_start", () => {
    if (!tracking) return;
    turns++;
    refreshSidebar?.();
    activeTui?.requestRender();
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") failed = event.message.stopReason === "error";
  });
  pi.on("session_compact_failed", (event) => { if (!event.willRetry && !event.aborted) failed = true; });
  pi.on("turn_end", () => { refreshSidebar?.(); activeTui?.requestRender(); });
  pi.on("session_info_changed", (_event, ctx) => { if (tracking) void projects.enter(ctx).catch(reportError); });
  pi.on("agent_settled", async (event, ctx) => {
    if (!tracking) return;
    finishRun();
    await projects.update(failed || event.aborted ? "failed" : "done", ctx).catch(reportError);
    refreshSidebar?.();
    await pollProjects().catch(reportError);
    activeTui?.requestRender();
  });
  pi.on("session_shutdown", cleanup);
}
