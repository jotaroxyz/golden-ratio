import { startWidgetServer, type WidgetServer } from "./widget.ts";

export interface WidgetServiceDeps {
  reportError: (error: unknown) => void;
}

/** Owns only the loopback widget endpoint and its last served snapshot. */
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

  async ensure(port: number, key: string): Promise<{ started: boolean; ready: boolean }> {
    const existing = this.widgetServer;
    if (existing && !existing.closed() && existing.port === port && existing.key === key) {
      return { started: false, ready: true };
    }
    this.stop();
    try {
      const server = await startWidgetServer({ port, key });
      this.widgetServer = server;
      this.widgetError = "";
      this.reportedWidgetError = "";
      return { started: true, ready: true };
    } catch (error) {
      this.widgetError = error instanceof Error ? error.message : String(error);
      if (this.widgetError !== this.reportedWidgetError) {
        this.reportedWidgetError = this.widgetError;
        this.deps.reportError(new Error(`widget endpoint: ${this.widgetError}`));
      }
      return { started: false, ready: false };
    }
  }

  setSnapshot(payload: Record<string, unknown>): void {
    this.widgetServer?.setSnapshot(payload);
    this.widgetSnapshotAt = Date.now();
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
  }

  shutdown(): void {
    this.stop();
  }
}
