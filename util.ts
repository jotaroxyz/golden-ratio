export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isRecordOf = <T>(value: unknown, check: (item: unknown) => item is T): value is Record<string, T> =>
  isRecord(value) && Object.values(value).every(check);

/** The host models active tools as a deduplicated set; order and duplicate spellings are not changes. */
export const sameTools = (left: readonly string[], right: readonly string[]): boolean => {
  const expected = new Set(left);
  const actual = new Set(right);
  if (expected.size !== actual.size) return false;
  for (const name of expected) if (!actual.has(name)) return false;
  return true;
};

/** One deduped error sink: identical repeated errors stay quiet until cleared or replaced. */
export class ErrorReporter {
  private last = "";
  private readonly notify: (message: string) => void;

  constructor(notify: (message: string) => void) {
    this.notify = notify;
  }

  report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (message === this.last) return;
    this.notify(this.last = message);
  }

  reset(): void {
    this.last = "";
  }
}
