import { homedir } from "node:os";
import {
  createBashToolDefinition,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  type BashToolInput,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { isRecord } from "../util.ts";
import { createBashqolOperations, type BackgroundJob } from "./bash-process.ts";
import { withShellOutput } from "./output.ts";
import { DEFAULT_TIMEOUT_SECONDS, normalizeShellArguments } from "./shell-args.ts";

const TIMEOUT_DESCRIPTION = `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_SECONDS})`;
type ShellDefinition = ReturnType<typeof createBashToolDefinition>;

function withTimeoutDescription<T extends TSchema>(parameters: T): T {
  const properties = (parameters as unknown as { properties?: unknown }).properties;
  return !isRecord(properties) || !isRecord(properties.timeout)
    ? parameters
    : {
        ...parameters,
        properties: {
          ...properties,
          timeout: { ...properties.timeout, description: TIMEOUT_DESCRIPTION },
        },
      };
}

function memoizeBy<A, S, T>(snapshot: (arg: A) => S, build: (state: S) => T): (arg: A) => T {
  let cached: readonly [key: string, result: T] | undefined;
  return (arg) => {
    const state = snapshot(arg);
    const key = JSON.stringify(state);
    if (cached?.[0] !== key) cached = [key, build(state)];
    return cached[1];
  };
}

function qolDefinition(
  template: ShellDefinition,
  shell: string,
  enabled: () => boolean,
  definitionFor: (cwd: string) => ShellDefinition,
  parameters = withTimeoutDescription(template.parameters),
): ShellDefinition {
  return {
    ...template,
    defaultActive: false,
    parameters,
    prepareArguments: (args: unknown) => (enabled() ? normalizeShellArguments(args, shell) : args as BashToolInput),
    execute: (toolCallId, params, signal, onUpdate, ctx) => definitionFor(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx),
  };
}

function registerOnce(pi: ExtensionAPI, enabled: () => boolean, create: () => ShellDefinition): () => void {
  let registered = false;
  const register = () => {
    if (!enabled() || registered) return;
    registered = true;
    pi.registerTool(create());
  };
  register();
  return register;
}

/** Replace the built-in bash tool with one that normalizes arguments, defaults timeouts, and preserves background jobs. */
export function registerBashqol(pi: ExtensionAPI, enabled: () => boolean, onSurvivors?: (job: BackgroundJob) => void): () => void {
  const definitionFor = memoizeBy(
    (cwd: string) => {
      const active = enabled();
      const settings = pi.getSettings();
      const shellPath = active ? settings.shellPath?.replace(/^~(?=$|[\\/])/, homedir()) : settings.shellPath;
      return [cwd, shellPath, settings.shellCommandPrefix, active] as const;
    },
    ([cwd, shellPath, prefix, active]) =>
      createBashToolDefinition(cwd, {
        shellPath,
        commandPrefix: prefix,
        ...(active ? { operations: createBashqolOperations({ shellPath, onSurvivors }) } : {}),
      }),
  );
  return registerOnce(pi, enabled, () => qolDefinition(createBashToolDefinition(process.cwd()), "bash", enabled, definitionFor));
}

export function createPowerShellqolDefinition(template: ShellDefinition, enabled: () => boolean): ShellDefinition {
  const definitionFor = memoizeBy(
    (cwd: string) => [cwd, enabled()] as const,
    ([cwd, current]) =>
      createPowerShellToolDefinition(cwd, current ? { operations: withShellOutput(createLocalPowerShellOperations()) } : undefined),
  );
  return qolDefinition(
    template,
    "powershell",
    enabled,
    definitionFor,
    enabled() ? withTimeoutDescription(template.parameters) : template.parameters,
  );
}

export function registerPowerShellqol(pi: ExtensionAPI, enabled: () => boolean): () => void {
  if (process.platform !== "win32") return () => {};
  return registerOnce(pi, enabled, () => createPowerShellqolDefinition(createPowerShellToolDefinition(process.cwd()), enabled));
}
