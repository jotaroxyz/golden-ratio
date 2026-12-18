import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSessionFacts, type SessionFacts } from "../session-facts.ts";
import { METRICS_ENTRY } from "../session.ts";

/** Metrics persistence and read-only session timing adapter over the shared session facts. */
export class SessionTracker {
  private readonly facts: SessionFacts;
  private readonly offSettled: () => void;
  private readonly offShutdown: () => void;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly reportError: (error: unknown) => void,
    facts: SessionFacts = getSessionFacts(pi),
  ) {
    this.facts = facts;
    this.offSettled = facts.on("agent_settled", (event) => {
      if (event.checkpoint) this.persist();
    });
    this.offShutdown = facts.on("session_shutdown", (event) => {
      if (event.finalized) this.persist();
    });
  }

  get tracking(): boolean {
    return this.facts.snapshot().tracking;
  }

  get working(): boolean {
    return this.facts.snapshot().working;
  }

  get elapsedMs(): number {
    return this.facts.snapshot().elapsedMs;
  }

  get turnCount(): number {
    return this.facts.snapshot().turns;
  }

  dispose(): void {
    this.offSettled();
    this.offShutdown();
  }

  private persist(): void {
    const snapshot = this.facts.snapshot();
    try {
      this.pi.appendEntry(METRICS_ENTRY, { elapsed: snapshot.elapsedMs, turns: snapshot.turns });
    } catch (error) { this.reportError(error); }
  }
}
