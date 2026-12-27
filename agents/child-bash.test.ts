import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PromptPipeline } from "../prompt.ts";
import { parsePersona, type Capabilities } from "./personas.ts";
import {
  CHILD_BASH_TIMEOUT_GRACE_SECONDS, CHILD_BASH_TIMEOUT_SECONDS, subagentComposition, wrapChildBash,
} from "./policy.ts";
import { wrapChildBash as reexportedWrapChildBash } from "./subagents.ts";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return run();
  } finally {
    if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
  }
}

function payloadCommand(wrapped: string): string {
  const match = /^export __PI_GR_BASH='([^']+)'; /.exec(wrapped);
  const payload = match?.[1];
  assert.ok(payload);
  return gunzipSync(Buffer.from(payload, "base64")).toString("utf8");
}

function bashToolCall(persona: ReturnType<typeof parsePersona>, capabilities: Capabilities) {
  const handlers = new Map<string, ((event: any) => any)[]>();
  const pi = {
    on: (event: string, handler: (event: any) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => { handlers.set(event, (handlers.get(event) ?? []).filter((entry) => entry !== handler)); };
    },
    registerTool: () => {},
    registerCommand: () => {},
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const pipeline = { setPersona: () => {}, setProfile: () => {} } as unknown as PromptPipeline;
  subagentComposition(persona, () => capabilities).install(pi, pipeline);
  const handler = handlers.get("tool_call")?.[0];
  assert.ok(handler);
  return (input: Record<string, unknown>) =>
    handler({ type: "tool_call", toolCallId: "call", toolName: "bash", input });
}

test("wrapChildBash round-trips arbitrary commands with timeout flags and message", () => {
  const command = `echo "quoted 'value'" 'single'\n雪 ☃\nprintf '%s\\n' "line 1"\nif true; then echo "$(date)"; fi`;
  const wrapped = wrapChildBash(command, 37);
  assert.equal(payloadCommand(wrapped), command);
  assert.match(wrapped, /\/usr\/bin\/timeout -k 5 37 \/usr\/bin\/bash -c /);
  assert.match(wrapped, /if \[ "\$rc" -eq 124 \] \|\| \[ "\$rc" -eq 137 \]; then echo "Command timed out after 37 seconds" >&2; fi/);
  assert.equal(reexportedWrapChildBash, wrapChildBash);
});

test("composition hook wraps allowed child bash calls on win32 and leaves blocked calls untouched", () => {
  const persona = parsePersona("worker", "---\nmode: all\ntools: read bash\n---\nCHILD");
  const call = bashToolCall(persona, { tools: ["read", "bash"], bash: null });
  withPlatform("win32", () => {
    const implicit: { command: string; timeout?: number } = { command: "echo hi" };
    assert.equal(call(implicit), undefined);
    assert.equal(implicit.timeout, CHILD_BASH_TIMEOUT_SECONDS + CHILD_BASH_TIMEOUT_GRACE_SECONDS);
    assert.equal(implicit.timeout, 910);
    assert.equal(payloadCommand(implicit.command), "echo hi");
    assert.match(implicit.command, /-k 5 900 \/usr\/bin\/bash/);
    assert.match(implicit.command, /Command timed out after 900 seconds/);

    const explicit: { command: string; timeout?: number } = { command: "printf 'x'", timeout: 42 };
    assert.equal(call(explicit), undefined);
    assert.equal(explicit.timeout, 52);
    assert.equal(payloadCommand(explicit.command), "printf 'x'");
    assert.match(explicit.command, /-k 5 42 \/usr\/bin\/bash/);
    assert.match(explicit.command, /Command timed out after 42 seconds/);
  });

  const restricted = bashToolCall(persona, { tools: ["read", "bash"], bash: ["pwd"] });
  withPlatform("win32", () => {
    const blocked: { command: string; timeout?: number } = { command: "echo hi", timeout: 7 };
    const result = restricted(blocked);
    assert.match(result.reason, /bash command is not allowed: echo/);
    assert.equal(blocked.command, "echo hi");
    assert.equal(blocked.timeout, 7);
  });
});

test("composition hook applies the default bash timeout without wrapping outside win32", () => {
  const persona = parsePersona("worker", "---\nmode: all\ntools: read bash\n---\nCHILD");
  const call = bashToolCall(persona, { tools: ["read", "bash"], bash: null });
  withPlatform("linux", () => {
    const implicit: { command: string; timeout?: number } = { command: "echo hi" };
    assert.equal(call(implicit), undefined);
    assert.equal(implicit.timeout, 900);
    assert.equal(implicit.command, "echo hi");

    const explicit: { command: string; timeout?: number } = { command: "echo hi", timeout: 42 };
    assert.equal(call(explicit), undefined);
    assert.equal(explicit.timeout, 42);
    assert.equal(explicit.command, "echo hi");
  });
});
