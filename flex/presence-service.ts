import type { PresenceState } from "./processes.ts";
import { buildActivity, DiscordPresence, type Activity } from "./presence.ts";

/** The coordinator-prepared activity push; Discord never selects ownership or reads config. */
export interface PresencePlan {
  clientId: string;
  activity: Activity;
}

export interface PresenceServiceDeps {
  reportError: (error: unknown) => void;
  notify: (message: string) => void;
  onStateChange: (state: PresenceState, error: string) => void;
}

/** Owns only the Discord IPC client and the activity currently pushed to it. */
export class PresenceService {
  private client?: DiscordPresence;
  private presenceState: PresenceState = "off";
  private presenceError = "";
  private reportedPresenceError = "";

  constructor(private readonly deps: PresenceServiceDeps) {}

  hasClient(): boolean {
    return this.client !== undefined;
  }

  state(): PresenceState {
    return this.presenceState;
  }

  clientState(): PresenceState | undefined {
    return this.client?.state;
  }

  error(): string | undefined {
    return this.client?.error;
  }

  apply(plan: PresencePlan): void {
    const client = this.getPresence();
    if (client.clientId !== plan.clientId || client.state === "off") client.start(plan.clientId);
    client.setActivity(plan.activity);
  }

  stop(): void {
    this.client?.stop();
    this.setPresenceState("off", "");
  }

  reset(): void {
    this.stop();
    this.client = undefined;
    this.presenceState = "off";
    this.presenceError = "";
    this.reportedPresenceError = "";
  }

  shutdown(): void {
    this.stop();
    this.client = undefined;
    this.presenceState = "off";
    this.presenceError = "";
  }

  private setPresenceState(state: PresenceState, error: string): void {
    if (state === this.presenceState && error === this.presenceError) return;
    this.presenceState = state;
    this.presenceError = error;
    this.deps.onStateChange(state, error);
  }

  private getPresence(): DiscordPresence {
    const existing = this.client;
    if (existing) return existing;
    const created = new DiscordPresence(() => {
      const presence = this.client;
      this.setPresenceState(presence?.state ?? "off", presence?.error ?? "");
      // The status callback only warns on a new error; reconnect attempts stay quiet.
      if (presence?.state === "connected") {
        this.reportedPresenceError = "";
        return;
      }
      const error = presence?.state === "error" ? presence.error : undefined;
      if (!error || error === this.reportedPresenceError) return;
      this.reportedPresenceError = error;
      this.deps.notify(`discord presence: ${error}`);
    });
    this.client = created;
    return created;
  }
}

// Keep buildActivity referenced for consumers that import it through this module.
export { buildActivity };
