import { startWidgetServer, type WidgetServer } from "./widget.ts";

export interface WidgetServiceDeps {
  reportError: (error: unknown) => void;
}

/** Owns only the loopback widget endpoint and its last served snapshot. */
type WidgetStartResult = { started: boolean; ready: boolean };

export class WidgetService {
  private widgetServer?: WidgetServer;
  private widgetError = "";
  private reportedWidgetError = "";
  private widgetSnapshotAt = 0;
  private generation = 0;
  private pending?: { port: number; key: string; generation: number; promise: Promise<WidgetStartResult> };

  constructor(private readonly deps: WidgetServiceDeps) {}

  status(): { running: boolean; error?: string; snapshotAt?: number } {
    return {
      running: this.widgetServer !== undefined,
      error: this.widgetError || undefined,
      snapshotAt: this.widgetSnapshotAt || undefined,
    };
  }

  async ensure(port: number, key: string): Promise<WidgetStartResult> {
    for (;;) {
      const existing = this.widgetServer;
      if (existing && !existing.closed() && existing.port === port && existing.key === key) {
        this.widgetError = "";
        this.reportedWidgetError = "";
        return { started: false, ready: true };
      }
      const pending = this.pending;
      if (pending) {
        if (pending.port === port && pending.key === key && pending.generation === this.generation) return await pending.promise;
        await pending.promise.catch(() => undefined);
        continue;
      }
      this.stop();
      const generation = ++this.generation;
      const promise = this.start(port, key, generation);
      const entry = { port, key, generation, promise };
      this.pending = entry;
      try {
        return await promise;
      } finally {
        if (this.pending === entry) this.pending = undefined;
      }
    }
  }

  private async start(port: number, key: string, generation: number): Promise<WidgetStartResult> {
    try {
      const server = await startWidgetServer({
        port,
        key,
        onError: (error) => {
          if (generation !== this.generation) return;
          const message = error instanceof Error ? error.message : String(error);
          this.widgetError = message;
          if (message !== this.reportedWidgetError) {
            this.reportedWidgetError = message;
            this.deps.reportError(new Error(`widget endpoint: ${message}`));
          }
          this.stop();
        },
      });
      if (generation !== this.generation) {
        server.close();
        return { started: false, ready: false };
      }
      this.widgetServer = server;
      this.widgetError = "";
      this.reportedWidgetError = "";
      return { started: true, ready: true };
    } catch (error) {
      if (generation === this.generation) {
        this.widgetError = error instanceof Error ? error.message : String(error);
        if (this.widgetError !== this.reportedWidgetError) {
          this.reportedWidgetError = this.widgetError;
          this.deps.reportError(new Error(`widget endpoint: ${this.widgetError}`));
        }
      }
      return { started: false, ready: false };
    }
  }

  setSnapshot(payload: Record<string, unknown>): void {
    this.widgetServer?.setSnapshot(payload);
    this.widgetSnapshotAt = Date.now();
  }

  stop(): void {
    this.generation++;
    this.pending = undefined;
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
