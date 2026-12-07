import assert from "node:assert/strict";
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
  assert.deepEqual(parseCapabilities("bash()"), { tools: ["bash"], bash: [] });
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
