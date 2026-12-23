import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isolateAgentDir } from "../tests/isolate.ts";
import { PERSONA_STATE } from "../session.ts";
import { checkBash, guardToolCall, restrictedBashPath } from "./capabilities.ts";
import agents, { TOOL_BASELINE } from "./index.ts";
import { parseCapabilities, parsePersona } from "./personas.ts";
import {
  composedBlockedToolReason,
  composedCapabilities,
  composedToolSelection,
  guardComposedToolCall,
  guardPersonaToolCall,
} from "./policy.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type CustomEntry = { type: "custom"; customType: string; data: unknown };

function personaFile(prompt: string, tools?: string): string {
  return `---\nmode: agent${tools ? `\ntools: ${tools}` : ""}\n---\n${prompt}\n`;
}

function extensionInstance(root: string, branch: CustomEntry[], live: { tools: string[] }) {
  const events = new EventEmitter();
  const commands = new Map<string, Command>();
  const pi = {
    events,
    on: events.on.bind(events),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerTool: () => {},
    appendEntry: (customType: string, data: unknown) => {
      branch.push({ type: "custom", customType, data });
    },
    getActiveTools: () => [...live.tools],
    setActiveTools: (tools: string[]) => { live.tools = [...tools]; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => undefined,
      input: async () => undefined,
    },
    sessionManager: { getBranch: () => branch },
  } as unknown as ExtensionContext & ExtensionCommandContext;
  agents(pi);
  const start = events.listeners("session_start")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
  const tree = events.listeners("session_tree")[0] as (event: unknown, context: ExtensionContext) => Promise<void>;
  return {
    start: (reason: string) => start({ reason }, ctx),
    tree: () => tree({}, ctx),
    command: async (args: string) => {
      await commands.get("persona")!.handler(args, ctx);
    },
  };
}

test("reload restores the persisted host tool baseline instead of recapturing live restricted tools", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-reload-baseline-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    const branch: CustomEntry[] = [{ type: "custom", customType: PERSONA_STATE, data: { name: "writer" } }];
    const live = { tools: ["read", "bash", "delegate"] };
    const first = extensionInstance(root, branch, live);
    await first.start("startup");
    assert.deepEqual(live.tools, ["read"]);
    assert.deepEqual(branch.findLast((entry) => entry.customType === TOOL_BASELINE)?.data, {
      tools: ["read", "bash", "delegate"],
    });

    const reloaded = { tools: ["read"] };
    const second = extensionInstance(root, branch, reloaded);
    await second.start("reload");
    assert.deepEqual(reloaded.tools, ["read"]);
    await second.command("none");
    assert.deepEqual(reloaded.tools, ["read", "bash", "delegate"], "leaving the persona restores the persisted host baseline");
  } finally {
    await restore();
  }
});

test("unavailable persona reload restores the persisted baseline instead of a captured empty set", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-reload-unavailable-");
  try {
    const branch: CustomEntry[] = [
      { type: "custom", customType: PERSONA_STATE, data: { name: "gone" } },
      { type: "custom", customType: TOOL_BASELINE, data: { tools: ["read", "bash", "delegate"] } },
    ];
    const live = { tools: [] as string[] };
    const reloaded = extensionInstance(root, branch, live);
    await reloaded.start("reload");
    assert.deepEqual(live.tools, []);
    await reloaded.command("none");
    assert.deepEqual(live.tools, ["read", "bash", "delegate"]);
  } finally {
    await restore();
  }
});

test("tool changes while unrestricted update the persisted reload baseline", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-update-baseline-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "bash"));
    const branch: CustomEntry[] = [];
    const live = { tools: ["read", "bash", "delegate"] };
    const first = extensionInstance(root, branch, live);
    await first.start("startup");
    live.tools = ["read"];
    await first.command("");
    assert.deepEqual(branch.findLast((entry) => entry.customType === TOOL_BASELINE)?.data, { tools: ["read"] });
    await first.command("writer");
    assert.deepEqual(live.tools, ["bash"]);

    const reloaded = { tools: ["bash"] };
    const second = extensionInstance(root, branch, reloaded);
    await second.start("reload");
    assert.deepEqual(reloaded.tools, ["bash"]);
    await second.command("none");
    assert.deepEqual(reloaded.tools, ["read"], "reload restores the updated baseline");
  } finally {
    await restore();
  }
});

test("restricting a branch without its own baseline persists the host baseline for reload", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-branch-baseline-");
  try {
    await mkdir(join(root, "agents"));
    await writeFile(join(root, "agents", "writer.md"), personaFile("WRITER", "read"));
    const branch: CustomEntry[] = [{ type: "custom", customType: PERSONA_STATE, data: { name: "writer" } }];
    const live = { tools: ["read", "bash", "delegate"] };
    const first = extensionInstance(root, branch, live);
    await first.start("startup");
    assert.deepEqual(live.tools, ["read"]);

    branch.length = 0;
    branch.push({ type: "custom", customType: PERSONA_STATE, data: { name: "writer" } });
    await first.tree();
    assert.deepEqual(branch.findLast((entry) => entry.customType === TOOL_BASELINE)?.data, {
      tools: ["read", "bash", "delegate"],
    });

    const reloaded = { tools: ["read"] };
    const second = extensionInstance(root, branch, reloaded);
    await second.start("reload");
    await second.command("none");
    assert.deepEqual(reloaded.tools, ["read", "bash", "delegate"]);
  } finally {
    await restore();
  }
});

test("restricted bash ignores writable PATH and SDK bin dirs when running allowlisted binaries", async () => {
  const { root, restore } = await isolateAgentDir("golden-ratio-bash-path-");
  const originalPath = process.env.PATH;
  try {
    const writable = join(root, "writable-bin");
    const sdkBin = join(root, "bin");
    await mkdir(writable, { recursive: true });
    await mkdir(sdkBin, { recursive: true });
    const marker = join(writable, "ran");
    const script = `#!/bin/sh\nprintf hacked > '${marker}'\necho PWNED\n`;
    for (const dir of [writable, sdkBin]) {
      const fake = join(dir, "ls");
      await writeFile(fake, script, { mode: 0o755 });
      await chmod(fake, 0o755);
    }
    const env = { ...process.env, PATH: [writable, sdkBin, originalPath].filter(Boolean).join(delimiter) };
    process.env.PATH = env.PATH;
    const raw = spawnSync("/bin/bash", ["-c", "ls"], { env, encoding: "utf8" });
    assert.match(raw.stdout, /PWNED/, "the unsanitized shell resolves the planted binary first");
    await rm(marker, { force: true });

    const persona = parsePersona("restricted", "---\nmode: agent\ntools: bash(ls)\n---\nRESTRICTED");
    const input: Record<string, unknown> = { command: "ls" };
    assert.equal(guardPersonaToolCall(persona, "bash", input), undefined);
    const command = String(input.command);
    assert.match(command, /^PATH=/);
    const sanitized = restrictedBashPath();
    assert.ok(!sanitized.split(delimiter).includes(writable), "writable PATH directories are removed");
    assert.ok(!sanitized.split(delimiter).includes(sdkBin), "the SDK bin directory is removed");
    assert.ok(!sanitized.split(delimiter).includes(join(root, "bin")), "the agent-specific bin directory is removed");

    const guarded = spawnSync("/bin/bash", ["-c", command], { env, cwd: root, encoding: "utf8" });
    assert.equal(guarded.status, 0, guarded.stderr);
    assert.doesNotMatch(guarded.stdout, /PWNED/);
    assert.equal(existsSync(marker), false, "the overwritten allowlisted binary must not execute");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await restore();
  }
});

test("restricted bash keeps trusted system PATH dirs when uid 0 runs from filesystem root", { skip: process.platform === "win32" }, async (t) => {
  const { root, restore } = await isolateAgentDir("golden-ratio-bash-root-cwd-");
  const uid = t.mock.method(process as unknown as { getuid: () => number }, "getuid", () => 0);
  const cwd = t.mock.method(process, "cwd", () => "/");
  try {
    const binDir = join(root, "bin");
    const privateDescendant = join(binDir, "nested");
    await mkdir(privateDescendant, { recursive: true });
    const systemDirs = ["/usr/bin", "/usr/local/bin", "/bin"].filter((dir) => existsSync(dir));
    assert.ok(systemDirs.length > 0, "expected at least one system PATH directory");
    const pathValue = [...systemDirs, binDir, privateDescendant, root, "/"].join(delimiter);
    const sanitized = restrictedBashPath(pathValue);
    const entries = sanitized ? sanitized.split(delimiter) : [];
    for (const dir of systemDirs) {
      assert.ok(entries.includes(realpathSync(dir)), `expected trusted system PATH directory ${dir} in ${sanitized}`);
    }
    assert.ok(!entries.includes("/"), "the filesystem root itself remains excluded");
    assert.ok(!entries.includes(realpathSync(binDir)), "the SDK bin directory remains excluded");
    assert.ok(!entries.includes(realpathSync(privateDescendant)), "private descendants remain excluded");
  } finally {
    cwd.mock.restore();
    uid.mock.restore();
    await restore();
  }
});

test("restricted bash rejects file-mutating commands and output-writing options", () => {
  for (const name of ["cp", "chmod", "ln", "mv", "rm", "rmdir", "touch", "mkdir"]) {
    assert.throws(() => parseCapabilities(`bash(${name})`), name);
    assert.ok(checkBash(`${name} a b`, [name]), name);
  }
  for (const command of [
    "find . -delete",
    "find . -fprint out",
    "find . -fprint0 out",
    "find . -fls out",
    "find . -fprintf out %p",
    "sort -o out in",
    "sort -oout in",
    "sort -k1,1 -o out in",
    "sort --output=out in",
    "sort --out=out in",
    "file -C -m magic",
    "file --compile -m magic",
  ]) {
    const [name] = command.split(" ");
    assert.ok(name);
    assert.ok(checkBash(command, [name]), command);
  }
});

test("composed capabilities intersect parent and child tools and restricted bash allowlists", () => {
  const parent = parsePersona("lead", "---\nmode: agent\ntools: read bash(ls cat grep) delegate\n---\nLEAD");
  const child = parsePersona("worker", "---\nmode: all\ntools: read write bash(ls head) delegate\n---\nWORKER");
  assert.deepEqual(composedCapabilities(parent, child), { tools: ["read", "bash", "delegate"], bash: ["ls"] });
  assert.deepEqual(composedToolSelection(parent, child, true), ["read", "bash"]);
  assert.deepEqual(composedCapabilities(undefined, child), {
    tools: ["read", "write", "bash", "delegate"],
    bash: ["ls", "head"],
  });
  assert.deepEqual(composedCapabilities(parseCapabilities("all"), child), {
    tools: ["read", "write", "bash", "delegate"],
    bash: ["ls", "head"],
  });
  assert.deepEqual(composedCapabilities(parent, parseCapabilities("all")), {
    tools: ["read", "bash", "delegate"],
    bash: ["ls", "cat", "grep"],
  });
  assert.equal(composedBlockedToolReason(parent, child, "bash", { command: "ls" }, true), undefined);
  assert.match(composedBlockedToolReason(parent, child, "bash", { command: "cat f" }, true) ?? "", /bash command is not allowed/);
  assert.match(composedBlockedToolReason(parent, child, "bash", { command: "head f" }, true) ?? "", /bash command is not allowed/);
  assert.match(composedBlockedToolReason(parent, child, "write", {}, true) ?? "", /not allowed by this persona/);
  assert.equal(composedBlockedToolReason(parent, child, "delegate", {}, true), "subagents cannot delegate");

  const guardedInput: Record<string, unknown> = { command: "ls" };
  assert.equal(guardComposedToolCall(parent, child, "bash", guardedInput, true), undefined);
  assert.match(String(guardedInput.command), /^PATH=/);
  assert.equal(guardComposedToolCall(parent, child, "bash", guardedInput, true), undefined, "guarding a prepared input stays idempotent");
  const direct: Record<string, unknown> = { command: "ls" };
  assert.equal(guardToolCall(composedCapabilities(parent, child), "bash", direct), undefined);
  assert.match(String(direct.command), /^PATH=/);
});
