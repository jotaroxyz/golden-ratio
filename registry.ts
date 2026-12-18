import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface EventChannel<T> {
  readonly channel: string;
  /** Subscribe a handler that receives the live payload broadcast on the channel. */
  on(pi: ExtensionAPI, handler: (payload: T) => void): void;
  /** Broadcast a payload to every registered handler. */
  emit(pi: ExtensionAPI, payload: T): void;
}

export interface Registry<T> extends EventChannel<T[]> {
  /** Register entries (or a provider evaluated at collect time) appended to each collected batch. */
  contribute(pi: ExtensionAPI, items: T[] | (() => T[])): void;
  /** Broadcast an empty batch and return every contribution in registration order. */
  collect(pi: ExtensionAPI): T[];
}

export function createEventChannel<T>(channel: string): EventChannel<T> {
  return {
    channel,
    on(pi, handler) {
      pi.events.on(channel, (payload) => { handler(payload as T); });
    },
    emit(pi, payload) {
      pi.events.emit(channel, payload);
    },
  };
}

export function createRegistry<T>(channel: string): Registry<T> {
  const events = createEventChannel<T[]>(channel);
  return {
    ...events,
    contribute(pi, items) {
      events.on(pi, (entries) => { entries.push(...(typeof items === "function" ? items() : items)); });
    },
    collect(pi) {
      const entries: T[] = [];
      events.emit(pi, entries);
      return entries;
    },
  };
}
