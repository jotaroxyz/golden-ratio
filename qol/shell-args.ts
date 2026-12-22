import type { BashToolInput } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../util.ts";

export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TIMEOUT_MS = 2_147_483_647;
const COMMAND_ALIASES = ["cmd", "script"] as const;
const TIMEOUT_ALIASES = ["timeout_seconds", "timeoutSeconds", "timeout_sec", "timeoutSec", "timeount_sec"] as const;
const TIMEOUT_PATTERN = /^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)?$/i;

function parseTimeout(value: unknown, shell: string): number {
  function fail(reason: string): never {
    throw new Error(
      `${shell}: ${reason}, got ${typeof value === "string" || (typeof value === "object" && value !== null) ? JSON.stringify(value) : String(value)}`,
    );
  }
  let seconds: number;
  if (typeof value === "number") seconds = value;
  else if (typeof value === "string") {
    const match = TIMEOUT_PATTERN.exec(value.trim());
    if (!match) fail('timeout must be a number of seconds (for example 30 or "30s")');
    seconds = Number(match[1]);
  } else fail("timeout must be a number of seconds");
  if (!Number.isFinite(seconds) || seconds <= 0) fail("timeout must be a positive number of seconds");
  if (seconds * 1000 > MAX_TIMEOUT_MS) fail(`timeout must be at most ${MAX_TIMEOUT_MS / 1000} seconds`);
  return seconds;
}

function firstPresent(input: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (input[key] !== undefined && input[key] !== null) return input[key];
}

/** Read a shell command from canonical or alias-form arguments; canonical names win. */
export function shellCommandArgument(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  const command = firstPresent(args, ["command", ...COMMAND_ALIASES]);
  return typeof command === "string" ? command : undefined;
}

/**
 * Fold common argument aliases into the shell tool schema shape and fill the default timeout.
 * Runs before schema validation, so everything it returns is what validation and execute see.
 */
export function normalizeShellArguments(args: unknown, shell = "bash"): BashToolInput {
  if (!isRecord(args)) return args as BashToolInput;
  const input: Record<string, unknown> = { ...args };
  const command = firstPresent(input, ["command", ...COMMAND_ALIASES]);
  const timeout = firstPresent(input, ["timeout", ...TIMEOUT_ALIASES]);
  for (const alias of [...COMMAND_ALIASES, ...TIMEOUT_ALIASES]) delete input[alias];
  if (command !== undefined) input.command = command;
  input.timeout = timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : parseTimeout(timeout, shell);
  return input as BashToolInput;
}
