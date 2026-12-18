import { homedir } from "node:os";
import {
  createBashToolDefinition,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  type BashOperations,
  type BashToolInput,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { isRecord } from "../util.ts";
import { createBashqolOperations } from "./bash-process.ts";
import type { BackgroundJob } from "./jobs.ts";
import { createShellOutput } from "./output.ts";
import { DEFAULT_TIMEOUT_SECONDS, normalizeShellArguments } from "./shell-args.ts";

const TIMEOUT_DESCRIPTION = `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT_SECONDS})`;
type BashDefinition = ReturnType<typeof createBashToolDefinition>;
type PowerShellDefinition = ReturnType<typeof createPowerShellToolDefinition>;

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${homedir()}${path.slice(1)}`;
  return path;
}

function withTimeoutDescription<T extends TSchema>(parameters: T): T {
  const schema = parameters as unknown as { properties?: unknown };
  const properties = isRecord(schema.properties) ? schema.properties : undefined;
  if (!properties || !isRecord(properties.timeout)) return parameters;
  return {
    ...parameters,
    properties: { ...properties, timeout: { ...properties.timeout, description: TIMEOUT_DESCRIPTION } },
  };
}

function createCleanPowerShellOperations(): BashOperations {
  const local = createLocalPowerShellOperations();
  return {
    async exec(command, cwd, options) {
      const output = createShellOutput(options.onData);
      try {
        return await local.exec(command, cwd, { ...options, onData: (data) => { output.push(data); } });
      } finally {
        output.flush();
      }
    },
  };
}

/** Replace the built-in bash tool with one that normalizes arguments, defaults timeouts, and preserves background jobs. */
export function registerBashqol(
  pi: ExtensionAPI,
  enabled: () => boolean,
  onSurvivors?: (job: BackgroundJob) => void,
): () => void {
  let template: BashDefinition | undefined;
  let registered = false;
  let cached: { key: string; definition: BashDefinition } | undefined;
  const definitionFor = (cwd: string): BashDefinition => {
    const active = enabled();
    const settings = pi.getSettings();
    const shellPath = settings.shellPath ? (active ? expandHome(settings.shellPath) : settings.shellPath) : undefined;
    const key = JSON.stringify([cwd, shellPath, settings.shellCommandPrefix, active]);
    if (cached?.key === key) return cached.definition;
    const definition: BashDefinition = createBashToolDefinition(cwd, {
      shellPath,
      commandPrefix: settings.shellCommandPrefix,
      ...(active ? { operations: createBashqolOperations({ shellPath, onSurvivors }) } : {}),
    });
    cached = { key, definition };
    return definition;
  };
  const register = () => {
    if (!enabled() || registered) return;
    registered = true;
    template ??= createBashToolDefinition(process.cwd());
    pi.registerTool({
      ...template,
      defaultActive: false,
      parameters: withTimeoutDescription(template.parameters),
      prepareArguments(args: unknown): BashToolInput {
        if (!enabled()) return args as BashToolInput;
        return normalizeShellArguments(args, "bash");
      },
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return definitionFor(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
  };
  register();
  return register;
}

export function createPowerShellqolDefinition(
  template: PowerShellDefinition,
  enabled: () => boolean,
): PowerShellDefinition {
  const active = enabled();
  let cached: { key: string; definition: PowerShellDefinition } | undefined;
  const definitionFor = (cwd: string): PowerShellDefinition => {
    const current = enabled();
    const key = JSON.stringify([cwd, current]);
    if (cached?.key === key) return cached.definition;
    const definition = createPowerShellToolDefinition(cwd, current
      ? { operations: createCleanPowerShellOperations() }
      : undefined);
    cached = { key, definition };
    return definition;
  };
  return {
    ...template,
    defaultActive: false,
    parameters: active ? withTimeoutDescription(template.parameters) : template.parameters,
    prepareArguments(args: unknown): BashToolInput {
      if (!enabled()) return args as BashToolInput;
      return normalizeShellArguments(args, "powershell");
    },
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return definitionFor(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

export function registerPowerShellqol(pi: ExtensionAPI, enabled: () => boolean): () => void {
  if (process.platform !== "win32") return () => {};
  let template: PowerShellDefinition | undefined;
  let registered = false;
  const register = () => {
    if (!enabled() || registered) return;
    registered = true;
    template ??= createPowerShellToolDefinition(process.cwd());
    pi.registerTool(createPowerShellqolDefinition(template, enabled));
  };
  register();
  return register;
}
