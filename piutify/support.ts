export const columns = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

export function rescue<T>(run: () => T, fallback: (error: unknown) => T): T {
  try {
    return run();
  } catch (error) {
    return fallback(error);
  }
}

export const attempt = <T>(run: () => T, fallback: T): T => rescue(run, () => fallback);
export const bestEffort = (run: () => void): void => { rescue(run, () => undefined); };
export const bestEfforts = (tasks: readonly (() => void)[]): void => { for (const task of tasks) bestEffort(task); };
