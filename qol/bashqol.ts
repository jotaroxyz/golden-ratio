import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createBashToolDefinition,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  defineTool,
  getPackageDir,
  type BashToolInput,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { isRecord } from "../util.ts";
import { createBashqolOperations, type BackgroundJob, type BackgroundJobs } from "./bash-process.ts";
import { withShellOutput } from "./output.ts";
import { DEFAULT_TIMEOUT_SECONDS, normalizeShellArguments } from "./shell-args.ts";

/** Use the host's shell-path normalization so qol accepts exactly what the built-in shell tool accepts. */
const hostPaths = await import(pathToFileURL(join(getPackageDir(), "dist/utils/paths.js")).href) as {
  normalizePath(input: string): string;
};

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

export function createBashqolDefinition(
  getSettings: () => ReturnType<ExtensionAPI["getSettings"]>,
  enabled: () => boolean,
  onSurvivors?: (job: BackgroundJob) => void,
): ShellDefinition {
  const definitionFor = memoizeBy(
    (cwd: string) => {
      const active = enabled();
      const settings = getSettings();
      const shellPath = settings.shellPath === undefined ? undefined : hostPaths.normalizePath(settings.shellPath);
      return [cwd, shellPath, settings.shellCommandPrefix, active] as const;
    },
    ([cwd, shellPath, prefix, active]) =>
      createBashToolDefinition(cwd, {
        shellPath,
        commandPrefix: prefix,
        ...(active ? { operations: createBashqolOperations({ shellPath, onSurvivors }) } : {}),
      }),
  );
  return qolDefinition(createBashToolDefinition(process.cwd()), "bash", enabled, definitionFor);
}

/** Replace the built-in bash tool with one that normalizes arguments, defaults timeouts, and preserves background jobs. */
export function registerBashqol(pi: ExtensionAPI, enabled: () => boolean, onSurvivors?: (job: BackgroundJob) => void): () => void {
  return registerOnce(pi, enabled, () => createBashqolDefinition(() => pi.getSettings(), enabled, onSurvivors));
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

/** Shell tool definitions for a session that supplies its tools without registering an extension. */
export function createShellQolDefinitions(
  getSettings: () => ReturnType<ExtensionAPI["getSettings"]>,
  enabled: () => boolean,
  jobs: BackgroundJobs,
): ToolDefinition[] {
  if (!enabled()) return [];
  return [
    defineTool(createBashqolDefinition(getSettings, enabled, jobs.add)),
    ...(process.platform === "win32" ? [defineTool(createPowerShellqolDefinition(createPowerShellToolDefinition(process.cwd()), enabled))] : []),
  ];
}

/** Kill background shell jobs when the session settles or shuts down. */
export function registerShellQolCleanup(pi: ExtensionAPI, jobs: BackgroundJobs): void {
  pi.on("agent_settled", () => void jobs.killAll());
  pi.on("session_shutdown", () => { jobs.killAll(); });
}

/** Register the shell overrides and background-job cleanup for one session. */
export function registerShellQol(pi: ExtensionAPI, enabled: () => boolean, jobs: BackgroundJobs): () => void {
  const refreshers = [registerBashqol(pi, enabled, jobs.add), registerPowerShellqol(pi, enabled)];
  registerShellQolCleanup(pi, jobs);
  return () => refreshers.forEach((refresh) => refresh());
}
