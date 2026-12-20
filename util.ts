export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isRecordOf = <T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T> =>
  isRecord(value) && Object.values(value).every(check);

export const sameTools = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((name, index) => name === right[index]);

/** One deduped error sink: identical repeated errors stay quiet until cleared or replaced. */
export class ErrorReporter {
  private last = "";

  constructor(private readonly notify: (message: string) => void) {}

  report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (message === this.last) return;
    this.last = message;
    this.notify(message);
  }

  reset(): void {
    this.last = "";
  }
}
