import { clockTime } from "../format.ts";
import type { SessionFacts } from "../session-facts.ts";
import { generateWidgetKey, sanitizeConfig } from "./config.ts";
import type { FlexActivity } from "./activity-service.ts";
import type { PresenceService } from "./presence-service.ts";
import { selectProcess } from "./processes.ts";
import { buildWidgetPayload, startWidgetServer, widgetLocalUrl, type WidgetServer } from "./widget.ts";

export interface WidgetServiceDeps {
  facts: SessionFacts;
  activity: FlexActivity;
  presence: PresenceService;
  reportError: (error: unknown) => void;
}

/** Owns the loopback widget endpoint and its cached snapshot. */
export class WidgetService {
  private widgetServer?: WidgetServer;
  private widgetError = "";
  private reportedWidgetError = "";
  private widgetSnapshotAt = 0;

  constructor(private readonly deps: WidgetServiceDeps) {}

  status(): { running: boolean; error?: string; snapshotAt?: number } {
    return {
      running: this.widgetServer !== undefined,
      error: this.widgetError || undefined,
      snapshotAt: this.widgetSnapshotAt || undefined,
    };
  }

  statusText(): string {
    const widget = this.deps.activity.config().widget;
    if (!widget.enabled) return "widget off";
    if (!this.widgetServer) return `widget error (${this.widgetError || "starting"})`;
    return `widget on · ${widgetLocalUrl(widget.port, widget.key)}${this.widgetSnapshotAt ? ` · snapshot ${clockTime(new Date(this.widgetSnapshotAt))}` : ""}`;
  }

  stop(): void {
    this.widgetServer?.close();
    this.widgetServer = undefined;
    this.widgetSnapshotAt = 0;
  }

  resetSession(): void {
    this.stop();
    this.widgetError = "";
    this.reportedWidgetError = "";
    this.widgetSnapshotAt = 0;
  }

  shutdown(): void {
    this.stop();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const config = this.deps.activity.config();
    await this.deps.activity.applyConfig(sanitizeConfig({ ...config, widget: { ...config.widget, enabled } }, config));
  }

  // The widget rides the presence refresh cadence: a loopback server in the
  // selected window serving the snapshot rebuilt by each refresh. Requests
  // never scan sessions, so they stay well inside the widget site's timeout.
  async sync(options: { refresh?: boolean } = {}): Promise<void> {
    const ctx = this.deps.facts.context();
    const snapshot = this.deps.facts.snapshot();
    if (this.deps.activity.isStopped() || !snapshot.interactive || !ctx) return;
    const config = this.deps.activity.config();
    if (!config.widget.enabled) {
      this.stop();
      this.widgetError = "";
      return;
    }
    if (!config.widget.key) {
      const next = sanitizeConfig({ ...config, widget: { ...config.widget, key: generateWidgetKey() } }, config);
      await this.deps.activity.applyConfig(next);
      return;
    }
    const processes = this.deps.presence.activeProcesses();
    const chosen = selectProcess(processes, config.source);
    if (chosen && chosen.pid !== process.pid) {
      this.stop();
      return;
    }
    let started = false;
    const existing = this.widgetServer;
    let server: WidgetServer;
    if (existing && !existing.closed() && existing.port === config.widget.port && existing.key === config.widget.key) {
      server = existing;
    } else {
      this.stop();
      try {
        server = await startWidgetServer({ port: config.widget.port, key: config.widget.key });
        this.widgetServer = server;
        this.widgetError = "";
        this.reportedWidgetError = "";
        started = true;
      } catch (error) {
        this.widgetError = error instanceof Error ? error.message : String(error);
        if (this.widgetError !== this.reportedWidgetError) {
          this.reportedWidgetError = this.widgetError;
          this.deps.reportError(new Error(`widget endpoint: ${this.widgetError}`));
        }
        return;
      }
    }
    if (options.refresh === false && !started) return;
    const fresh = await this.deps.activity.variableContext(ctx, processes.length, 120_000, undefined, true);
    server.setSnapshot(buildWidgetPayload(fresh));
    this.widgetSnapshotAt = Date.now();
  }
}
