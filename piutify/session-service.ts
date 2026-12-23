import {spawn} from "node:child_process";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import {getSupportedThinkingLevels} from "@earendil-works/pi-ai/models";
import {colorToHex, stripTerminalSequences, truncateToWidth, visibleWidth, type RgbColor, type Terminal, type TerminalColors, type TUI} from "@earendil-works/pi-tui";
import {dockHost, dockSlots} from "../host.ts";
import {contributeSettings, toggleSetting} from "../settings.ts";
import {entryUsage, METRICS_ENTRY, sessionTranscriptEntries, usageCost, type SessionHeader} from "../session.ts";
import {sessionKey, type SessionFactEvents, type SessionFacts, type SessionGuard } from "../session-facts.ts";
import {PiutifyConfigStore, parseConversationWidth, type PiutifyConfig} from "./config.ts";
import {installConversationColumn} from "./conversation.ts";
import {installCompactDock, sidebarWidth} from "./dock.ts";
import {SidebarProjects, type SidebarProject, type SidebarSession} from "./projects.ts";
import {contextLabel, directoryLabel, PiutifySidebar, sidebarContext, viewSidebarSession, type SidebarAction, type SidebarData} from "./sidebar.ts";
import {installThinCursor, PiutifyEditor} from "./editor.ts";
import {installThinkingPanels} from "./thinking.ts";
import {installCollapsedToolImages, registerToolReceipts} from "./tools.ts";
import {installUserPrompts} from "./user.ts";
import {attempt, bestEffort, bestEfforts, columns, rescue} from "./support.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type BoolKey = "sidebar" | "centerConversation" | "minimalPrompt" | "toolPreviews";
type SetFooter = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
type FooterData = Parameters<SetFooter>[2];

const FOOTER_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const shimmerColors = ["thinkingHigh", "accent", "muted", "dim"] as const;
/** Every level the host supports, derived from the host itself through a full-capability model. */
const ALL_THINKING_LEVELS = getSupportedThinkingLevels({
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh", max: "max" },
} as unknown as Model<never>);

const osc = (code: number, color?: string) => `\x1b]${code}${color ? `;${color}` : ""}\x07`;
const rgb = (color: RgbColor) => `#${[color.r, color.g, color.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;

export function footerLine(left: string, right: string, width: number): string[] {
  width = columns(width);
  if (!width) return [];
  const clean = (text: string) => text.replace(/[\r\n\t\u2028\u2029]+/g, " ");
  const rightText = truncateToWidth(clean(right), width, "…");
  const leftText = truncateToWidth(clean(left), Math.max(0, width - visibleWidth(rightText) - 2), "…");
  return visibleWidth(leftText) ? [leftText + " ".repeat(width - visibleWidth(leftText) - visibleWidth(rightText)) + rightText] : [rightText];
}

let shimmerText: string | undefined;
let shimmerCells: string[] = [];
export function footerShimmer(text: string, theme: Theme, frame: number): string {
  const visible = stripTerminalSequences(text);
  if (shimmerText !== visible) {
    shimmerText = visible;
    shimmerCells = Array.from(FOOTER_SEGMENTER.segment(visible), ({ segment }) => segment);
  }
  const cells = shimmerCells;
  if (!cells.length) return "";
  const center = frame % cells.length;
  const colorAt = (index: number) => shimmerColors[Math.min(Math.abs(index - center), 3)]!;
  let output = "";
  for (let start = 0; start < cells.length;) {
    const color = colorAt(start);
    let end = start + 1;
    while (end < cells.length && colorAt(end) === color) end++;
    output += theme.fg(color, cells.slice(start, end).join(""));
    start = end;
  }
  return output;
}

export interface ActionOptions {
  /** Called once a preview has rendered, so the session controller can acknowledge it. */
  onViewed?: (session: SidebarSession) => void;
}

export interface PiutifyActionDeps {
  pi: ExtensionAPI;
  projects: SidebarProjects;
  session: SessionGuard;
}

/** Interaction executor; the session controller owns its dispatch and resulting state changes. */
export class PiutifyActions {
  constructor(private readonly deps: PiutifyActionDeps) {}

  async perform(action: SidebarAction, ctx: ExtensionContext, options: ActionOptions = {}): Promise<void> {
    const session = this.deps.session.identity();
    const current = () => this.deps.session.isCurrent(session);
    if (action.type === "model") {
      const models = ctx.scopedModels.length ? ctx.scopedModels.map(({ model }) => model) : ctx.modelRegistry.getAvailable();
      const labels = models.map((model) => `${model.provider}/${model.id}`);
      const choice = await ctx.ui.select("model", labels);
      const selected = models.find((_model, index) => labels[index] === choice);
      if (selected && current() && !await this.deps.pi.setModel(selected)) ctx.ui.notify("model authentication unavailable", "warning");
    } else if (action.type === "thinking") {
      const levels = ctx.model ? getSupportedThinkingLevels(ctx.model) : ALL_THINKING_LEVELS;
      const choice = await ctx.ui.select("thinking", [...levels]);
      const level = levels.find((level) => level === choice);
      if (level && current()) this.deps.pi.setThinkingLevel(level);
    } else if (action.type === "terminal") {
      await openProjectTerminal(action.cwd);
    } else {
      const item = action.type === "session" ? action.session : action.project;
      if (!item.file) return ctx.ui.notify("session has no saved messages", "info");
      const viewedSession = action.type === "session" ? action.session : action.project.sessions.find((session) => session.file === item.file);
      await viewSidebarSession(ctx, item.file, () => current() && viewedSession ? options.onViewed?.(viewedSession) : undefined);
    }
  }

  async showProjects(ctx: ExtensionContext, options: ActionOptions = {}): Promise<void> {
    const session = this.deps.session.identity();
    const rows = await this.deps.projects.read();
    if (!this.deps.session.isCurrent(session)) return;
    const choice = await ctx.ui.select("projects", rows.map((project) => project.cwd));
    const project = rows.find((project) => project.cwd === choice);
    if (project && this.deps.session.isCurrent(session)) await this.perform({ type: "project", project }, ctx, options);
  }
}

// theme files color panels; osc 10/11 color the terminal canvas between them.
interface TerminalOwner {
  layers: TerminalCanvas[];
  original: TerminalColors;
  written: { foreground?: string; background?: string };
  overrides: { foreground: Set<string>; background: Set<string> };
}

const terminalOwners = new WeakMap<Terminal, TerminalOwner>();

const mergeOriginal = (original: TerminalColors, next: TerminalColors): TerminalColors => ({
  ...original,
  ...(next.foreground !== undefined ? { foreground: next.foreground } : {}),
  ...(next.background !== undefined ? { background: next.background } : {}),
  ...(next.palette !== undefined ? { palette: next.palette } : {}),
});

const terminalBaseline = (channel: "foreground" | "background", color: RgbColor | undefined): string | undefined =>
  color === undefined ? undefined : osc(channel === "foreground" ? 10 : 11, rgb(color));

const themeOverride = (theme: Theme | undefined): { foreground: string; background: string } | undefined => {
  if (!theme) return undefined;
  try {
    if (theme.name !== "piutify-dark" && theme.name !== "piutify-light") return undefined;
    return {
      foreground: osc(10, colorToHex(theme.colors.text)),
      background: osc(11, colorToHex(theme.colors.toolSuccessBg)),
    };
  } catch {
    return undefined;
  }
};

export class TerminalCanvas {
  private original: TerminalColors;
  private theme?: Theme;
  private owner?: TerminalOwner;

  constructor(private readonly terminal: Terminal, original: TerminalColors) {
    this.original = original;
  }

  setOriginal(colors: TerminalColors): void {
    this.original = colors;
    const owner = this.owner ?? terminalOwners.get(this.terminal);
    if (!owner) return;
    const accepted: TerminalColors = {};
    for (const channel of ["foreground", "background"] as const) {
      const color = colors[channel];
      if (color === undefined) continue;
      // A query issued while piutify's OSC override was active can report piutify's own colors as the baseline.
      if (owner.overrides[channel].has(terminalBaseline(channel, color)!)) continue;
      accepted[channel] = color;
    }
    const idle = owner.layers.length === 0;
    if (accepted.foreground !== undefined && (idle || owner.original.foreground === undefined)) {
      owner.original = mergeOriginal(owner.original, { foreground: accepted.foreground });
    }
    if (accepted.background !== undefined && (idle || owner.original.background === undefined)) {
      owner.original = mergeOriginal(owner.original, { background: accepted.background });
    }
    if (colors.palette !== undefined && (idle || owner.original.palette === undefined)) {
      owner.original = mergeOriginal(owner.original, { palette: colors.palette });
    }
    this.sync(owner);
  }

  apply(theme: Theme): void {
    this.theme = theme;
    let owner = terminalOwners.get(this.terminal);
    if (!owner) {
      owner = { layers: [], original: { ...this.original }, written: {}, overrides: { foreground: new Set(), background: new Set() } };
      terminalOwners.set(this.terminal, owner);
    }
    this.owner = owner;
    if (!owner.layers.includes(this)) owner.layers.push(this);
    this.sync(owner);
  }

  restore(): void {
    const owner = this.owner ?? terminalOwners.get(this.terminal);
    if (!owner) return;
    const index = owner.layers.indexOf(this);
    if (index >= 0) owner.layers.splice(index, 1);
    this.sync(owner);
  }

  private sync(owner: TerminalOwner): void {
    const top = owner.layers.at(-1);
    const override = themeOverride(top?.theme);
    if (override) {
      owner.overrides.foreground.add(override.foreground);
      owner.overrides.background.add(override.background);
    }
    const desired = (
      channel: "foreground" | "background",
      overrideSequence: string | undefined,
      baseline: string | undefined,
      reset: string,
    ): string | undefined => {
      if (overrideSequence !== undefined) return overrideSequence;
      if (owner.written[channel] === undefined) return undefined;
      return baseline ?? reset;
    };
    const foreground = desired("foreground", override?.foreground, terminalBaseline("foreground", owner.original.foreground), osc(110));
    const background = desired("background", override?.background, terminalBaseline("background", owner.original.background), osc(111));
    const parts: string[] = [];
    if (foreground !== undefined && foreground !== owner.written.foreground) parts.push(foreground);
    if (background !== undefined && background !== owner.written.background) parts.push(background);
    if (parts.length === 0) return;
    try {
      this.terminal.write(parts.join(""));
    } catch {
      return;
    }
    if (foreground !== undefined && foreground !== owner.written.foreground) owner.written.foreground = foreground;
    if (background !== undefined && background !== owner.written.background) owner.written.background = background;
  }
}

function launch(cwd: string, command: string, args: string[], waitForExit = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: "ignore", shell: false, windowsHide: waitForExit });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      return waitForExit ? undefined : resolve();
    });
    if (waitForExit) child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} failed (${signal ?? `exit ${code}`})`)));
  });
}

export async function openProjectTerminal(cwd: string): Promise<void> {
  if (process.platform === "win32") {
    try {
      await launch(cwd, "wt.exe", ["-w", "new", "new-tab", "-d", "."]);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      await launch(cwd, "powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process powershell.exe -WorkingDirectory $PWD.ProviderPath -ErrorAction Stop",
      ], true);
    }
  } else if (process.platform === "darwin") return launch(cwd, "/usr/bin/open", ["-n", "-a", "Terminal", "."], true);
  else if (process.platform === "linux") return launch(cwd, "x-terminal-emulator", []);
  else throw new Error(`Opening a project terminal is unsupported on ${process.platform}`);
}

interface FooterView {
  active: boolean;
  sidebarVisible: boolean;
  idle: boolean;
  left: string;
  right: string;
}
const footerView = (active: boolean, sidebarVisible: boolean, idle: boolean, left = "", right = ""): FooterView => ({ active, sidebarVisible, idle, left, right });

/** The single Piutify session controller: owns session state changes, view data, timing, and interaction dispatch. */
export class SessionService {
  private readonly config = new PiutifyConfigStore((error) => this.reportError(error));
  private readonly projects = new SidebarProjects();
  private readonly actions: PiutifyActions;
  private readonly editorFactory: EditorFactory = (tui, theme, keys) => new PiutifyEditor(tui, theme, keys, () => this.getRenderTheme());
  private activeTui?: TUI;
  private cleaning?: Promise<void>;
  private canvasInstance?: TerminalCanvas;
  private terminalReady = false;
  private restoreTerminal?: () => void;
  private currentContext?: ExtensionContext;
  private renderTheme!: Theme;
  private reportedError = "";
  private readonly disposers: (() => void)[] = [];
  private readonly offs: (() => void)[] = [];
  private trackerOffs: (() => void)[] = [];
  private footerState: {
    footer?: ReturnType<SessionService["createFooter"]>;
    data?: FooterData;
  } = {};
  private readonly timer = {
    cadence: undefined as NodeJS.Timeout | undefined,
    animation: undefined as NodeJS.Timeout | undefined,
    ticks: 0,
    refreshAt: 0,
  };
  private view = {
    usageKey: undefined as string | undefined,
    usageBase: "",
    usageAt: 0,
    usage: undefined as ReturnType<ExtensionContext["getContextUsage"]>,
    usageLabel: "",
    sidebarSignature: "",
  };
  private cost = { sessionId: "", initialized: false, count: 0, total: 0, leaf: undefined as object | undefined, seen: new WeakSet<object>() };
  private previousEditor?: { factory: EditorFactory | undefined };
  private sidebar?: PiutifySidebar;
  private project = {
    rows: [] as SidebarProject[],
    signature: "",
    revision: -1,
    polling: false,
  };
  private sessionEpoch = 0;
  private pollTask?: Promise<void>;
  private readonly actionOptions: ActionOptions = {
    onViewed: (session: SidebarSession) => {
      const epoch = this.sessionEpoch;
      const identity = this.facts.identity();
      void this.projects.viewed(session).then(() => {
        if (epoch !== this.sessionEpoch || !this.facts.isCurrent(identity)) return;
        return this.pollProjects();
      }).catch(this.reportError);
    },
  };

  readonly reportError = (error: unknown): void => {
    const message = attempt(() => String(error), "unknown error");
    if (!this.currentContext || message === this.reportedError) return;
    this.reportedError = message;
    bestEffort(() => this.currentContext?.ui.notify(`piutify: ${message}`, "warning")); // a stale host context cannot be reported to.
  };

  private readonly guard = (run: () => void): void => rescue(run, this.reportError);
  private readonly requestRender = (): void => bestEffort(() => this.activeTui?.requestRender()); // a torn-down renderer cannot take the host down.
  private readonly invalidateTerminal = (): void => bestEffort(() => this.activeTui?.invalidate()); // a torn-down renderer cannot take the host down.

  constructor(private readonly pi: ExtensionAPI, private readonly facts: SessionFacts) {
    this.actions = new PiutifyActions({ pi, projects: this.projects, session: facts });
    const refresh = (): void => {
      this.refreshSidebarView();
      this.requestRender();
    };
    const ifTracking = (run: () => void): void => this.guard(() => facts.snapshot().tracking ? run() : undefined);
    this.offs.push(
      facts.on("session_start", ({ ctx }) => this.start(ctx).catch(this.reportError)),
      facts.on("agent_start", ({ ctx }) => ifTracking(() => {
        this.ensureAnimation();
        void this.projects.update("running", ctx).catch(this.reportError);
        refresh();
      })),
      facts.on("turn_start", () => ifTracking(() => {
        this.ensureAnimation();
        refresh();
      })),
      ...(["turn_end", "model_select", "thinking_level_select"] as const).map((event) => facts.on(event, () => this.guard(refresh))),
      ...(["branch_reset", "session_tree"] as const).map((event) => facts.on(event, () => {
        this.resetAccounting();
        this.guard(refresh);
      })),
      facts.on("session_info_changed", ({ ctx }) => ifTracking(() =>
        ctx ? void this.projects.rename(ctx).catch(this.reportError) : undefined)),
      facts.on("agent_settled", ({ outcome, ctx }: SessionFactEvents["agent_settled"]) => (async () => {
        if (!facts.snapshot().tracking) return;
        this.stopAnimation();
        const epoch = this.sessionEpoch;
        const identity = this.facts.identity();
        await this.projects.update(outcome, ctx).catch(this.reportError);
        if (epoch !== this.sessionEpoch || !this.facts.isCurrent(identity)) return;
        this.guard(refresh);
        await this.pollProjects().catch(this.reportError);
        if (epoch !== this.sessionEpoch || !this.facts.isCurrent(identity)) return;
        this.requestRender();
      })().catch(this.reportError)),
      facts.on("session_shutdown", () => this.cleanup()),
    );
    const offCompact = attempt(() => pi.on("session_compact", (_event, ctx?: ExtensionContext) => {
      if (!this.currentContext || (ctx !== undefined && sessionKey(ctx) !== sessionKey(this.currentContext)) || !facts.snapshot().tracking) return;
      this.resetAccounting();
      this.guard(refresh);
    }), () => {});
    this.offs.push(offCompact);
    registerToolReceipts(pi, () => this.config.cached().toolPreviews);
    this.registerSettings();
  }

  private installTerminal(_theme: Theme): void {
    const tui = this.activeTui;
    if (!tui) return;
    const terminalCanvas = new TerminalCanvas(tui.terminal, {});
    let restoreCursor: (() => void) | undefined;
    try {
      restoreCursor = installThinCursor(tui);
      const restore = () => {
        restoreCursor?.();
        terminalCanvas.restore();
      };
      process.once("exit", restore);
      this.restoreTerminal = restore;
      this.canvasInstance = terminalCanvas;
      this.terminalReady = false;
    } catch (error) {
      bestEffort(() => restoreCursor?.());
      bestEffort(() => terminalCanvas.restore());
      throw error;
    }
  }

  private async queryTerminalColors(_theme: Theme): Promise<void> {
    const tui = this.activeTui;
    const terminalCanvas = this.canvasInstance;
    if (!tui || !terminalCanvas) return;
    const epoch = this.sessionEpoch;
    const applyColors = (colors: TerminalColors): void => {
      if (epoch !== this.sessionEpoch || this.activeTui !== tui || this.canvasInstance !== terminalCanvas) return;
      terminalCanvas.setOriginal(colors);
      this.terminalReady = true;
      terminalCanvas.apply(this.getRenderTheme());
    };
    const query = tui.queryTerminalColors({
      timeoutMs: 100,
      onLateReply: (colors) => applyColors(colors),
    });
    const colors = await query;
    applyColors(colors);
  }

  private cleanupTerminal(): void {
    const restore = this.restoreTerminal;
    const tui = this.activeTui;
    this.restoreTerminal = undefined;
    this.canvasInstance = undefined;
    this.terminalReady = false;
    this.activeTui = undefined;
    bestEffort(() => tui?.invalidate()); // teardown must still restore the terminal.
    if (restore) {
      process.off("exit", restore);
      bestEffort(restore); // terminal restoration is best effort during teardown.
    }
  }

  private createFooter(tui: TUI, theme: Theme, footerData: FooterData) {
    // a stale renderer cannot crash branch updates.
    const unsubscribe = footerData.onBranchChange(() => attempt(() => tui.requestRender(), undefined));
    let frame = 0;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      attempt(() => unsubscribe(), undefined); // releasing a stale footer listener cannot crash teardown.
    };
    return {
      dispose,
      /** Advance the shimmer frame while the footer is the visible work indicator. */
      tick() {
        if (disposed) return;
        frame++;
        attempt(() => tui.requestRender(), undefined); // a stopped renderer cannot crash animation.
      },
      invalidate: () => {
        if (this.terminalReady) this.canvasInstance?.apply(this.getRenderTheme());
        this.sidebar?.invalidate();
      },
      render: (width: number): string[] => rescue(() => {
        const current = this.footerView();
        if (!current.active) return [];
        // pi reapplies its saved cursor setting after session_start during /reload.
        if (this.restoreTerminal && !tui.getShowHardwareCursor()) tui.setShowHardwareCursor(true);
        if (current.sidebarVisible) {
          this.refreshSidebarView();
          return [];
        }
        return footerLine(current.left, current.right, width).map((line) => current.idle ? theme.fg("dim", line) : footerShimmer(line, theme, frame));
      }, () => []),
    };
  }

  readonly getRenderTheme = (): Theme => this.currentContext ? (this.renderTheme = this.currentContext.ui.theme) : this.renderTheme;

  async start(ctx: ExtensionContext): Promise<void> {
    if (this.cleaning) await this.cleaning;
    if (this.currentContext || this.trackerOffs.length || this.footerState.footer || this.disposers.length) await this.cleanup();
    const epoch = ++this.sessionEpoch;
    Object.assign(this, { reportedError: "", currentContext: ctx, renderTheme: attempt(() => ctx.ui.theme, this.renderTheme) });
    this.resetViewCaches();
    const install = (dispose: () => void): void => {
      this.disposers.push(dispose);
    };
    try {
      this.config.get();
      if (epoch !== this.sessionEpoch) return;
      this.projects.reopen();
      await this.projects.enter(ctx).catch((error) => {
        if (epoch === this.sessionEpoch) this.reportError(error);
      });
      if (epoch !== this.sessionEpoch) return;
      if (ctx.mode !== "tui") return;
      this.trackerOffs.push(this.facts.on("agent_settled", (event) => event.checkpoint ? this.persistMetrics() : undefined));
      this.trackerOffs.push(this.facts.on("session_shutdown", (event) => event.finalized ? this.persistMetrics() : undefined));
      install(installCollapsedToolImages(() => this.config.cached().toolPreviews));
      install(installThinkingPanels(() => this.getRenderTheme()));
      install(installUserPrompts(() => this.getRenderTheme(), () => this.currentContext?.sessionManager.getBranch() ?? []));
      ctx.ui.setHeader((tui) => {
        this.activeTui = tui;
        return { render: () => [], invalidate() {} };
      });
      const sidebarComponent = this.createSidebar();
      ctx.ui.setFooter((tui, theme, footerData) => {
        this.activeTui = tui;
        this.footerState.data = footerData;
        return (this.footerState.footer = this.createFooter(tui, theme, footerData));
      });
      this.installTerminal(ctx.ui.theme);
      this.applyEditor(this.config.cached().minimalPrompt);
      const tui = this.activeTui;
      if (tui) {
        // Resolve slots before the compact dock replaces the fullscreen root with the sidebar wrapper.
        const slots = dockSlots(tui);
        if (!slots?.document || !slots.pending) throw new Error("piutify: unsupported native conversation layout");
        install(installCompactDock(tui, { component: sidebarComponent, enabled: () => this.sidebarVisible() }));
        for (const component of [slots.document, slots.pending]) {
          install(installConversationColumn(component,
            () => this.config.cached().centerConversation ? this.config.cached().conversationWidth : undefined));
        }
      }
      this.syncSidebar();
      this.startAnimation();
      await this.queryTerminalColors(ctx.ui.theme);
      if (epoch !== this.sessionEpoch) return;
      ctx.ui.setWorkingVisible(false);
      ctx.ui.setHiddenThinkingLabel("Thought");
    } catch (error) {
      if (epoch !== this.sessionEpoch) return;
      await this.cleanup();
      bestEffort(() => ctx.ui.notify(`piutify: ${String(error)}`, "error")); // the host context may already be gone.
    }
  }

  private readonly persistMetrics = (): void => {
    const snapshot = this.facts.snapshot();
    rescue(() => this.pi.appendEntry(METRICS_ENTRY, { elapsed: snapshot.elapsedMs, turns: snapshot.turns }), this.reportError);
  };

  private restoreEditor(): void {
    const ctx = this.currentContext;
    const previous = this.previousEditor;
    this.previousEditor = undefined;
    if (ctx && ctx.ui.getEditorComponent() === this.editorFactory) ctx.ui.setEditorComponent(previous?.factory);
  }

  private applyEditor(minimalPrompt = this.config.cached().minimalPrompt): void {
    const ctx = this.currentContext;
    if (!ctx) return;
    const current = ctx.ui.getEditorComponent();
    if (minimalPrompt && current !== this.editorFactory) {
      ctx.ui.setEditorComponent(this.editorFactory);
      this.previousEditor = { factory: current };
    } else if (!minimalPrompt && this.previousEditor) {
      this.restoreEditor();
    }
  }

  private stopSidebarCadence(): void {
    clearInterval(this.timer.cadence);
    Object.assign(this.timer, { cadence: undefined, ticks: 0 });
  }

  private startSidebarCadence(): void {
    if (this.timer.cadence || !this.sidebarVisible()) return;
    this.guard(() => this.refreshSidebarView());
    void this.pollProjects().catch(this.reportError);
    this.timer.ticks = 0;
    this.timer.cadence = setInterval(() => this.guard(() => {
      if (!this.sidebarVisible()) {
        this.stopSidebarCadence();
        return;
      }
      if (this.facts.snapshot().working) {
        this.refreshSidebarView();
        this.requestRender();
      }
      if (++this.timer.ticks % 2 === 0) void this.pollProjects().catch(this.reportError);
    }), 1000);
    this.timer.cadence.unref();
  }

  /** Start or stop the sidebar refresh cadence using the current configuration. */
  private syncSidebar(): void {
    this.stopSidebarCadence();
    if (!this.config.cached().sidebar || !this.currentContext) this.unfocusSidebar();
    else this.startSidebarCadence();
    this.invalidateTerminal();
    this.requestRender();
  }

  private dispatch(action: SidebarAction): void {
    if (this.currentContext) void this.actions.perform(action, this.currentContext, this.actionOptions).catch(this.reportError);
  }

  private showProjects(ctx: ExtensionContext): Promise<void> {
    return this.actions.showProjects(ctx, this.actionOptions);
  }

  cleanup(): Promise<void> {
    if (this.cleaning) return this.cleaning;
    const task = this.performCleanup().finally(() => {
      if (this.cleaning === task) this.cleaning = undefined;
    });
    this.cleaning = task;
    return task;
  }

  private async performCleanup(): Promise<void> {
    const pendingPoll = this.pollTask;
    this.pollTask = undefined;
    this.sessionEpoch++;
    Object.assign(this.project, { rows: [], signature: "", revision: -1, polling: false });
    for (const timer of [this.timer.cadence, this.timer.animation]) clearInterval(timer);
    Object.assign(this.timer, { cadence: undefined, animation: undefined, ticks: 0 });
    bestEfforts(this.trackerOffs.splice(0).reverse()); // teardown must still release every other resource.
    this.unfocusSidebar();
    bestEffort(() => this.restoreEditor()); // restore the host editor while the session context is still available.
    bestEffort(() => this.sidebar?.update(undefined)); // cleanup must still release the component.
    this.sidebar = undefined;
    bestEffort(() => { this.renderTheme = this.currentContext?.ui.theme ?? this.renderTheme; }); // retain the last usable render theme.
    this.currentContext = undefined;
    bestEffort(() => this.footerState.footer?.dispose()); // teardown must still release every other resource.
    this.footerState.footer = this.footerState.data = undefined;
    bestEfforts(this.disposers.splice(0).reverse()); // keep restoring the remaining seams.
    bestEffort(() => this.cleanupTerminal()); // teardown must still release every other resource.
    this.previousEditor = undefined;
    this.resetViewCaches();
    await pendingPoll?.catch(this.reportError);
    await this.projects.close().catch(this.reportError);
  }

  async dispose(): Promise<void> {
    bestEfforts(this.offs.splice(0).reverse());
    await this.cleanup();
  }

  private registerSettings(): void {
    const { pi, config } = this;
    const setSidebar = async (enabled: boolean): Promise<void> => {
      await config.set({ sidebar: enabled });
      if (this.currentContext) this.syncSidebar();
      if (enabled && this.tooNarrow()) this.currentContext?.ui.notify("piutify: sidebar needs at least 100 columns", "warning");
    };
    const setConversation = async (patch: Partial<Pick<PiutifyConfig, "centerConversation" | "conversationWidth">>): Promise<void> => {
      await config.set(patch);
      this.invalidateTerminal();
      this.requestRender();
    };
    const setWidth = async (value: string): Promise<void> => setConversation({ conversationWidth: parseConversationWidth(value) });
    const setPreviews = async (enabled: boolean): Promise<void> => {
      await config.set({ toolPreviews: enabled });
      this.invalidateTerminal();
      this.requestRender();
    };
    const toggle = (id: string, key: BoolKey, label: (on: boolean) => string, set?: (enabled: boolean) => Promise<void>) =>
      toggleSetting({ id, label, get: () => config.cached()[key], set: set ?? ((enabled) => config.set({ [key]: enabled })) });
    contributeSettings(pi, () => [
      toggle("piutify.sidebar", "sidebar", (on) => on ? `sidebar on${this.tooNarrow() ? " · needs 100+ columns" : ""}` : "sidebar off", setSidebar),
      toggle("piutify.center", "centerConversation", (on) => `center conversation ${on ? "on" : "off"}`, (enabled) => setConversation({ centerConversation: enabled })),
      {
        id: "piutify.width",
        label: `conversation width ${config.cached().conversationWidth}`,
        run: (args) => setWidth(args),
        open: async (ctx) => {
          await ctx.ui.input("conversation width", String(config.cached().conversationWidth))
            .then((value) => value !== undefined ? setWidth(value) : undefined);
        },
      },
      {
        id: "piutify.projects",
        label: "projects",
        open: (ctx) => this.showProjects(ctx),
        run: (_args, ctx) => this.showProjects(ctx),
      },
      toggle("piutify.prompt", "minimalPrompt", (on) => `minimal prompt ${on ? "on" : "off"}`, async (enabled) => {
        await config.set({ minimalPrompt: enabled });
        this.applyEditor();
      }),
      toggle("piutify.previews", "toolPreviews", (on) => `tool previews ${on ? "on" : "off"}`, setPreviews),
    ]);
    pi.registerShortcut("ctrl+shift+b", {
      description: "focus piutify sidebar",
      handler: async () => {
        const { currentContext: ctx, sidebar: component, activeTui: tui } = this;
        if (!ctx || !component || tui?.hasOverlay()) return;
        if (component.focused) return this.unfocusSidebar();
        if (!config.cached().sidebar) await setSidebar(true);
        if (!this.sidebarVisible()) return;
        tui?.setFocus(component);
        tui?.requestRender();
      },
    });
  }

  private resetCost(): void {
    this.cost = { sessionId: "", initialized: false, count: 0, total: 0, leaf: undefined, seen: new WeakSet<object>() };
  }

  private readonly resetAccounting = (): void => {
    this.resetCost();
    Object.assign(this.view, { usageKey: undefined, usageBase: "", usageAt: 0, usage: undefined, usageLabel: "", sidebarSignature: "" });
  };

  private readonly resetViewCaches = (): void => {
    this.resetAccounting();
  };

  private readonly statusText = (): string => [...(this.footerState.data?.getExtensionStatuses().values() ?? [])].filter(Boolean).join(" · ");
  private readonly sidebarVisible = (): boolean => this.currentContext !== undefined
    && this.config.cached().sidebar
    && sidebarWidth(this.activeTui?.terminal.columns ?? 0) > 0;
  private readonly tooNarrow = (): boolean => sidebarWidth(this.activeTui?.terminal.columns ?? 0) === 0;

  private readonly createSidebar = (): PiutifySidebar => (this.sidebar = new PiutifySidebar(
    () => this.getRenderTheme(),
    () => this.activeTui?.terminal.rows ?? 1,
    () => this.activeTui?.requestRender(),
    (action) => this.currentContext && this.sidebarVisible() && !this.activeTui?.hasOverlay() ? this.dispatch(action) : undefined,
    () => this.unfocusSidebar(),
  ));

  private unfocusSidebar(): void {
    const sidebar = this.sidebar;
    const tui = this.activeTui;
    if (!sidebar?.focused || !tui) return;
    bestEffort(() => dockHost(tui)?.editor ? tui.setFocus(dockHost(tui)?.editor.children[0] ?? null) : undefined); // the dock may already be torn down.
  }

  private async pollProjects(): Promise<void> {
    if (!this.sidebarVisible() || this.project.polling) return;
    const epoch = this.sessionEpoch;
    const identity = this.facts.identity();
    this.project.polling = true;
    const task = this.projects.read().then((rows) => {
      if (epoch !== this.sessionEpoch || !this.facts.isCurrent(identity) || !this.sidebarVisible()) return;
      const revision = this.projects.revision;
      if (revision === this.project.revision) return;
      Object.assign(this.project, { revision, signature: `rev:${revision}`, rows });
      this.refreshSidebarView();
      this.requestRender();
    }).finally(() => {
      if (epoch === this.sessionEpoch) this.project.polling = false;
    });
    this.pollTask = task;
    try { await task; } finally { if (this.pollTask === task) this.pollTask = undefined; }
  }

  private usageContext(ctx: ExtensionContext, usage: ReturnType<ExtensionContext["getContextUsage"]>): ExtensionContext {
    return { getContextUsage: () => usage, model: ctx.model } as unknown as ExtensionContext;
  }

  private usageSnapshot(ctx: ExtensionContext, leafKey: string | null | undefined, modelKey: string, working: boolean): ReturnType<ExtensionContext["getContextUsage"]> {
    const sessionId = ctx.sessionManager.getSessionId();
    const base = `${sessionId}:${modelKey}`;
    const key = `${base}:${leafKey ?? ""}`;
    const view = this.view;
    if (view.usageKey === key) return view.usage;
    const now = Date.now();
    if (view.usageKey !== undefined && view.usageBase === base && working && now - view.usageAt < 1000) return view.usage;
    const usage = ctx.getContextUsage();
    Object.assign(view, {
      usageKey: key,
      usageBase: base,
      usageAt: now,
      usage,
      usageLabel: contextLabel(this.usageContext(ctx, usage)),
    });
    return usage;
  }

  private transcriptEntries(ctx: ExtensionContext): readonly unknown[] {
    const manager = ctx.sessionManager as typeof ctx.sessionManager & { getHeader?: () => SessionHeader | null };
    const header = typeof manager.getHeader === "function" ? manager.getHeader() : undefined;
    return sessionTranscriptEntries(manager.getBranch(), header);
  }

  private transcriptCost(ctx: ExtensionContext): number {
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    if (sessionId !== this.cost.sessionId) {
      this.resetCost();
      this.cost.sessionId = sessionId;
    }
    const entries = this.transcriptEntries(ctx);
    const extended = manager as Partial<ExtensionContext["sessionManager"]> & { getEntryCount?: () => number };
    if (typeof extended.getLeafEntry !== "function" || typeof extended.getEntry !== "function") {
      return this.rebuildCost(entries, undefined);
    }
    const count = entries.length;
    const leaf = extended.getLeafEntry();
    if (this.cost.initialized && count === this.cost.count && leaf === this.cost.leaf) return this.cost.total;
    if (!this.cost.initialized || count < this.cost.count) return this.rebuildCost(entries, leaf);
    const fresh: object[] = [];
    let cursor = leaf;
    while (cursor && !this.cost.seen.has(cursor)) {
      fresh.push(cursor);
      if (!cursor.parentId) break;
      cursor = extended.getEntry(cursor.parentId);
    }
    if (fresh.length !== count - this.cost.count) return this.rebuildCost(entries, leaf);
    for (const entry of fresh) {
      this.cost.seen.add(entry);
      const found = entryUsage(entry);
      if (found) this.cost.total += usageCost(found.usage);
    }
    this.cost.count += fresh.length;
    this.cost.leaf = leaf;
    this.cost.initialized = true;
    return this.cost.total;
  }

  private rebuildCost(entries: readonly unknown[], leaf: object | undefined): number {
    let total = 0;
    const seen = new WeakSet<object>();
    for (const entry of entries) {
      if (typeof entry === "object" && entry !== null) seen.add(entry);
      const found = entryUsage(entry);
      if (found) total += usageCost(found.usage);
    }
    this.cost = { sessionId: this.cost.sessionId, initialized: true, count: entries.length, total, leaf, seen };
    return total;
  }

  private refreshSidebarView(): void {
    const ctx = this.currentContext;
    if (!ctx || !this.sidebarVisible()) return;
    const { model, working, elapsedMs, turns, thinking } = this.facts.snapshot();
    const modelKey = `${model?.provider}/${model?.id}`;
    this.usageSnapshot(ctx, ctx.sessionManager.getLeafId(), modelKey, working || !ctx.isIdle());
    const sidebarUsage = sidebarContext(this.usageContext(ctx, this.view.usage), this.transcriptCost(ctx));
    const modelLabel = model?.name ?? model?.id ?? "no model";
    const statuses = this.statusText();
    const signature = JSON.stringify([
      working, Math.floor(elapsedMs / 1000), turns, modelLabel, thinking, sidebarUsage, statuses, this.project.signature,
    ]);
    if (signature === this.view.sidebarSignature) return;
    this.view.sidebarSignature = signature;
    this.sidebar?.update({
      cwd: ctx.cwd,
      elapsed: elapsedMs,
      working,
      turns,
      model: modelLabel,
      thinking,
      context: sidebarUsage,
      statuses,
      projects: this.project.rows,
    } satisfies SidebarData);
  }

  private footerView(): FooterView {
    const ctx = this.currentContext;
    if (!ctx) return footerView(false, false, true);
    if (this.sidebarVisible()) {
      this.startSidebarCadence();
      return footerView(true, true, ctx.isIdle());
    }
    this.stopSidebarCadence();
    this.unfocusSidebar();
    const statuses = this.statusText();
    const { model, thinking: level } = this.facts.snapshot();
    const idle = ctx.isIdle();
    const modelKey = `${model?.provider}/${model?.id}`;
    this.usageSnapshot(ctx, ctx.sessionManager.getLeafId(), modelKey, !idle);
    const left = [directoryLabel(ctx.cwd), this.footerState.data?.getGitBranch(), statuses].filter(Boolean).join(" · ");
    const right = [model?.name ?? model?.id ?? "no model", level === "off" ? "" : level, this.view.usageLabel].filter(Boolean).join(" · ");
    return footerView(true, false, idle, left, right);
  }

  private stopAnimation(): void {
    clearInterval(this.timer.animation);
    this.timer.animation = undefined;
  }

  private ensureAnimation(): void {
    if (this.timer.animation || !this.activeTui || !this.currentContext || this.currentContext.mode !== "tui") return;
    this.startAnimation();
  }

  private startAnimation(): void {
    this.stopAnimation();
    this.timer.refreshAt = 0;
    this.timer.animation = setInterval(() => this.guard(() => {
      const ctx = this.currentContext;
      if (!ctx || ctx.isIdle()) {
        this.stopAnimation();
        return;
      }
      const now = Date.now();
      if (now - this.timer.refreshAt >= 1000) {
        this.timer.refreshAt = now;
        this.config.get();
      }
      if (this.sidebarVisible()) this.sidebar?.animate();
      else this.footerState.footer?.tick();
    }), 80);
    this.timer.animation.unref();
  }
}
