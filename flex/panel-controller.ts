import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configPath, usageCachePath } from "../paths.ts";
import type { SessionFacts } from "../session-facts.ts";
import { isRecord } from "../util.ts";
import { openBrowser } from "../web.ts";
import type { FlexActivity } from "./activity-service.ts";
import { generateWidgetKey, sanitizeConfig } from "./config.ts";
import { buildPanelState } from "./panel-state.ts";
import type { PresenceService } from "./presence-service.ts";
import { selectProcess } from "./processes.ts";
import { startPanel, type Panel } from "./web/server.ts";
import type { WidgetService } from "./widget-service.ts";

export interface PanelControllerDeps {
  facts: SessionFacts;
  activity: FlexActivity;
  presence: PresenceService;
  widget: WidgetService;
  reportError: (error: unknown) => void;
}

/** Owns the browser panel process and its state/config/reconnect endpoints. */
export class PanelController {
  private panel?: Panel;

  constructor(private readonly deps: PanelControllerDeps) {}

  private async panelState() {
    this.deps.activity.reloadConfig();
    const stats = await this.deps.activity.store.get();
    const ctx = this.deps.facts.context();
    const config = this.deps.activity.config();
    const processes = this.deps.presence.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    const local = !chosen || chosen.pid === process.pid;
    const localContext = local && ctx
      ? await this.deps.activity.variableContext(ctx, processes.length, 5000, stats).catch(() => undefined)
      : undefined;
    return buildPanelState({
      config,
      stats,
      processes,
      selected: chosen ?? this.deps.presence.selfInfo(),
      local,
      localContext,
      cwd: ctx?.cwd,
      presenceState: this.deps.presence.publicState(),
      presenceError: this.deps.presence.clientError(),
      widgetStatus: this.deps.widget.status(),
      startOfSession: this.deps.facts.snapshot().startedAt,
      configPath: configPath(),
      cachePath: usageCachePath(),
      sessionDirs: this.deps.activity.scannedDirs(),
    });
  }

  private async panelSave(body: unknown): Promise<{ ok: boolean }> {
    this.deps.activity.reloadConfig();
    const config = this.deps.activity.config();
    const patch = isRecord(body) ? body : {};
    const presencePatch = isRecord(patch.presence) ? { ...config.presence, ...patch.presence } : config.presence;
    const widgetPatch = isRecord(patch.widget) ? { ...config.widget, ...patch.widget } : config.widget;
    const next = sanitizeConfig(
      { source: config.source, presence: presencePatch, widget: widgetPatch, usage: patch.usage ?? config.usage },
      config,
    );
    await this.deps.activity.applyConfig(next);
    return { ok: true };
  }

  private async panelSource(body: unknown): Promise<{ ok: boolean }> {
    this.deps.activity.reloadConfig();
    const config = this.deps.activity.config();
    const source = isRecord(body) ? body.source : undefined;
    await this.deps.activity.applyConfig(sanitizeConfig({ ...config, source }, config));
    return { ok: true };
  }

  private async panelWidget(body: unknown): Promise<{ ok: boolean; error?: string; key?: string }> {
    this.deps.activity.reloadConfig();
    const action = isRecord(body) ? body.action : undefined;
    if (action !== "regenerate") return { ok: false, error: "unknown action" };
    const config = this.deps.activity.config();
    await this.deps.activity.applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config));
    return { ok: true, key: this.deps.activity.config().widget.key };
  }

  async open(ctx: ExtensionCommandContext): Promise<void> {
    void this.deps.activity.store.get().catch(() => {});
    let panel = this.panel;
    if (panel?.closed()) panel = undefined;
    if (!panel) {
      panel = await startPanel({
        state: () => this.panelState(),
        save: (body) => this.panelSave(body),
        source: (body) => this.panelSource(body),
        widget: (body) => this.panelWidget(body),
        reconnect: () => {
          this.deps.presence.stopPresence();
          void this.deps.presence.syncPresence(true).catch(this.deps.reportError);
        },
      });
    }
    this.panel = panel;
    const url = panel.url;
    ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
  }

  close(): void {
    this.panel?.close();
    this.panel = undefined;
  }
}
