import type { BashToolInput } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../util.ts";

export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

const COMMAND_ALIASES = ["cmd", "script"] as const;
const TIMEOUT_ALIASES = ["timeout_seconds", "timeoutSeconds", "timeout_sec", "timeoutSec", "timeount_sec"] as const;
const TIMEOUT_PATTERN = /^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)?$/i;

const isPresent = (value: unknown): boolean => value !== undefined && value !== null;

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

function parseTimeout(value: unknown, shell: string): number {
  let seconds: number;
  if (typeof value === "number") {
    seconds = value;
  } else if (typeof value === "string") {
    const match = TIMEOUT_PATTERN.exec(value.trim());
    if (!match) {
      throw new Error(`${shell}: timeout must be a number of seconds (for example 30 or "30s"), got ${describe(value)}`);
    }
    seconds = Number(match[1]);
  } else {
    throw new Error(`${shell}: timeout must be a number of seconds, got ${describe(value)}`);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`${shell}: timeout must be a positive number of seconds, got ${describe(value)}`);
  }
  if (seconds * 1000 > MAX_TIMEOUT_MS) {
    throw new Error(`${shell}: timeout must be at most ${MAX_TIMEOUT_SECONDS} seconds, got ${describe(value)}`);
  }
  return seconds;
}

/**
 * Fold common argument aliases into the shell tool schema shape and fill the default timeout.
 * Runs before schema validation, so everything it returns is what validation and execute see.
 */
export function normalizeShellArguments(args: unknown, shell = "bash"): BashToolInput {
  if (!isRecord(args)) return args as BashToolInput;
  const input: Record<string, unknown> = { ...args };
  let command = isPresent(input.command) ? input.command : undefined;
  if (command === undefined) {
    for (const alias of COMMAND_ALIASES) {
      if (isPresent(input[alias])) {
        command = input[alias];
        break;
      }
    }
  }
  let timeout = isPresent(input.timeout) ? input.timeout : undefined;
  if (timeout === undefined) {
    for (const alias of TIMEOUT_ALIASES) {
      if (isPresent(input[alias])) {
        timeout = input[alias];
        break;
      }
    }
  }
  for (const alias of [...COMMAND_ALIASES, ...TIMEOUT_ALIASES]) delete input[alias];
  if (command !== undefined) input.command = command;
  input.timeout = timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : parseTimeout(timeout, shell);
  return input as BashToolInput;
}
