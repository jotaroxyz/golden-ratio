import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkBash, checkTool } from "./capabilities.ts";
import { childPersonas, mainPersonas, parseCapabilities, parsePersona } from "./personas.ts";

test("agent-files expose exactly the supported fields and default to main-agent personas", () => {
  const basic = parsePersona("writer", "---\ndescription: private description\n---\nwrite well");
  assert.equal(basic.name, "writer");
  assert.equal(basic.mode, "agent");
  assert.equal(basic.prompt, "write well");
  assert.equal(basic.tools, null);
  const shared = parsePersona("worker", "\uFEFF---\r\nmode: all\r\ntools: read, bash(ls grep echo)\r\n---\r\nwork");
  const child = parsePersona("scout", "---\nmode: subagent\n---\nlook");
  assert.deepEqual(mainPersonas([basic, shared, child]).map((item) => item.name), ["writer", "worker"]);
  assert.deepEqual(childPersonas([basic, shared, child]).map((item) => item.name), ["worker", "scout"]);
  assert.deepEqual(shared.tools, ["read", "bash"]);
  assert.deepEqual(shared.bash, ["ls", "grep", "echo"]);
  assert.equal(parsePersona("plain", "plain prompt").prompt, "plain prompt");
  for (const header of [
    "name: bad", "model: bad", "mode: invalid", "mode: [agent]", "tools: [read]", "tools: bash (ls)", "tools: bash(ls)bash", "description: [bad]",
    "false", "123", "'text'", "- item",
  ]) {
    assert.throws(() => parsePersona("bad", `---\n${header}\n---\nprompt`), header);
  }
  assert.throws(() => parsePersona("bad", "---\nmode: all\nprompt"));
});

test("capabilities distinguish unrestricted tools from an empty bash command list", () => {
  for (const value of [undefined, null, "", "   ", "all"]) assert.deepEqual(parseCapabilities(value), { tools: null, bash: null });
  assert.deepEqual(parseCapabilities("read bash"), { tools: ["read", "bash"], bash: null });
  assert.deepEqual(parseCapabilities("bash()"), { tools: [], bash: null });
  assert.throws(() => parseCapabilities("read read"));
  assert.throws(() => parseCapabilities("read(ls)"));
  assert.match(checkTool(parseCapabilities("read bash(ls)"), "write", {})!, /not allowed/);
  assert.equal(checkTool(parseCapabilities("bash"), "bash", { command: "anything $(arbitrary)" }), undefined);
});

test("restricted bash checks every literal command and rejects indirect shell execution", () => {
  const allowed = ["ls", "grep", "echo"];
  for (const command of [
    "ls -la", "ls | grep 'hello world'", "echo '$(literal)' && ls", "echo \"hello world\"; grep a file", "echo one\necho two", "ls &&\n echo yes", "echo a # comment\nls", "'l's", "echo a\\\nb", "echo 'a; rm file'", "echo \"a; rm file\"",
  ]) assert.equal(checkBash(command, allowed), undefined, command);
  for (const command of [
    "rm file", "ls; rm file", "ls | rm file", "ls && rm file", "ls || rm file", "echo $(rm file)", "echo `rm file`", "echo \"$(rm file)\"", "echo <(rm file)", "echo x > file", "echo x & ls", "(ls)", "{ ls; }", "l*", "l[s]", "X=1 ls", "eval ls", "bash -c ls", "ls &&", "ls |", "echo 'unfinished", "echo \\", "", "# no command", "ls &&\n", "ls ||; echo x",
  ]) assert.ok(checkBash(command, allowed), command);
});

test("restricted bash distinguishes empty input, optional separators, and required commands across newlines", () => {
  for (const [command, valid] of [
    ["\n# comment\necho one;\n\n", true],
    ["echo one &&\n# comment\necho two", true],
    ["echo one |\n\necho two", true],
    ["\n# comment\n", false],
    ["echo one &&\n# comment\n", false],
    ["echo one;\n; echo two", false],
    ["echo one |\n; echo two", false],
  ] as const) assert.equal(checkBash(command, ["echo"]) === undefined, valid, command);
});

test("frontmatter parsing fails closed on shifted or malformed fences", () => {
  for (const source of [
    "\n---\nmode: subagent\ntools: read\n---\nlook",
    "  ---\nmode: subagent\ntools: read\n---\nlook",
    "---\nmode: subagent\ntools: read\n---oops\nlook",
    "---\nmode: subagent\ntools: read\n--- \nlook",
    "--- \nmode: subagent\n---\nlook",
    "---oops\nmode: subagent\n---\nlook",
    "---\nmode: subagent\n---oops\n---\nlook",
  ]) assert.throws(() => parsePersona("bad", source), JSON.stringify(source));
});

test("tool lists accept trailing separators and reject reserved bash commands", () => {
  assert.deepEqual(parseCapabilities("read,"), { tools: ["read"], bash: null });
  assert.deepEqual(parseCapabilities("read, bash(ls),"), { tools: ["read", "bash"], bash: ["ls"] });
  assert.deepEqual(parseCapabilities("read, bash(ls), "), { tools: ["read", "bash"], bash: ["ls"] });
  assert.throws(() => parseCapabilities(","));
  for (const name of ["time", "exec", "command", "eval", ".", "source", "builtin", "env", "xargs", "sh", "bash", "sudo", "trap", "alias", "hash"]) {
    assert.throws(() => parseCapabilities(`bash(${name})`), name);
    assert.ok(checkBash(`${name} touch /tmp/x`, [name]), name);
    assert.ok(checkBash(`'${name}' touch /tmp/x`, [name]), name);
  }
});

test("restricted bash rejects shell keywords and control constructs even if allowlisted", () => {
  const allowed = ["echo", "if", "then", "for", "do", "done", "while", "time", "exec", "command", "eval", ".", "source", "touch"];
  for (const command of [
    "if true; then touch /tmp/x; fi",
    "for x in a; do touch /tmp/x; done",
    "while true; do touch /tmp/x; done",
    "time touch /tmp/x",
    "exec touch /tmp/x",
    "command touch /tmp/x",
    "eval touch /tmp/x",
    ". ./script",
    "source ./script",
  ]) assert.ok(checkBash(command, allowed), command);
});

test("restricted bash blocks literal file-creation attempts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "golden-ratio-bash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "pwned");
  const allowed = [
    "ls", "echo", "time", "exec", "command", "eval", ".", "source", "builtin", "env", "xargs", "sh", "bash",
    "sudo", "nohup",
  ];
  for (const command of [
    `touch ${target}`,
    `echo x > ${target}`,
    `ls; touch ${target}`,
    `ls | touch ${target}`,
    `time touch ${target}`,
    `exec touch ${target}`,
    `command touch ${target}`,
    `eval touch ${target}`,
    `. ${target}`,
    `source ${target}`,
    `builtin touch ${target}`,
    `env touch ${target}`,
    `xargs touch ${target}`,
    `sh -c 'touch ${target}'`,
    `bash -c 'touch ${target}'`,
    `sudo touch ${target}`,
    `nohup touch ${target}`,
  ]) {
    assert.ok(checkBash(command, allowed), command);
    assert.equal(existsSync(target), false, command);
  }
});
