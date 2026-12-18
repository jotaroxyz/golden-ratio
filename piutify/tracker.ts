import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { METRICS_ENTRY, sessionMetrics } from "./metrics.ts";

export class SessionTracker {
  private active = false;
  private runStarted?: number;
  private elapsed = 0;
  private turns = 0;
  private failed = false;

  constructor(private readonly pi: ExtensionAPI, private readonly reportError: (error: unknown) => void) {}

  get tracking(): boolean { return this.active; }
  get working(): boolean { return this.runStarted !== undefined; }
  get elapsedMs(): number {
    return this.elapsed + (this.runStarted === undefined ? 0 : Math.max(0, Date.now() - this.runStarted));
  }
  get turnCount(): number { return this.turns; }

  start(entries: readonly SessionEntry[]): void {
    this.active = true;
    ({ elapsed: this.elapsed, turns: this.turns } = sessionMetrics(entries));
    this.runStarted = undefined;
    this.failed = false;
  }

  beginRun(): void {
    if (this.runStarted === undefined) {
      this.runStarted = Date.now();
      this.failed = false;
    }
  }

  incrementTurns(): void { this.turns++; }

  noteAssistantStop(stopReason: string | undefined): void { this.failed = stopReason === "error"; }

  noteCompactFailed(willRetry: boolean, aborted: boolean): void {
    if (!willRetry && !aborted) this.failed = true;
  }

  outcome(aborted: boolean): "done" | "failed" {
    return this.failed || aborted ? "failed" : "done";
  }

  finishRun(): void {
    if (this.runStarted === undefined) return;
    this.elapsed += Math.max(0, Date.now() - this.runStarted);
    this.runStarted = undefined;
    try { this.pi.appendEntry(METRICS_ENTRY, { elapsed: this.elapsed, turns: this.turns }); }
    catch (error) { this.reportError(error); }
  }

  stop(): void {
    this.finishRun();
    this.active = false;
  }
}
