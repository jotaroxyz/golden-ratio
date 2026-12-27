import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkBash, checkTool } from "./capabilities.ts";
import { capabilityPrompt, childPersonas, loadPersonas, mainPersonas, parseCapabilities, parsePersona } from "./personas.ts";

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
    "name: bad", "mode: invalid", "mode: [agent]", "tools: [read]", "tools: bash (ls)", "tools: bash(ls)bash", "description: [bad]",
    "false", "123", "'text'", "- item",
  ]) {
    assert.throws(() => parsePersona("bad", `---\n${header}\n---\nprompt`), header);
  }
  assert.throws(() => parsePersona("bad", "---\nmode: all\nprompt"));
});

test("personas parse optional model and thinking overrides", () => {
  const configured = parsePersona("worker", "---\nmodel: ' fixture/mock '\nthinking: ' high '\n---\nwork");
  assert.equal(configured.model, "fixture/mock");
  assert.equal(configured.thinking, "high");
  const blank = parsePersona("worker", "---\nmodel: '   '\nthinking: ''\n---\nwork");
  assert.equal("model" in blank, false);
  assert.equal("thinking" in blank, false);
  for (const header of ["model: [bad]", "model: 123", "thinking: [high]", "thinking: 1"]) {
    assert.throws(() => parsePersona("bad", `---\n${header}\n---\nprompt`), header);
  }
  assert.throws(() => parsePersona("bad", "---\nthinking: loud\n---\nprompt"), /thinking must be one of off, minimal, low, medium, high, xhigh, max/);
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


test("persona names reject sentinels, blanks, whitespace, and control characters", () => {
  for (const name of ["", "   ", " none", "none ", "none", "bad\nname", "bad\x1bname"]) {
    assert.throws(() => parsePersona(name, "prompt"), JSON.stringify(name));
  }
  assert.doesNotThrow(() => parsePersona("writer", "prompt"));
});

test("persona loading reports invalid, duplicate, and transiently unreadable files and recovers after chmod", async () => {
  const dir = mkdtempSync(join(tmpdir(), "golden-ratio-personas-"));
  try {
    writeFileSync(join(dir, ".md"), "---\nmode: agent\n---\nempty name");
    writeFileSync(join(dir, "none.md"), "---\nmode: agent\n---\nreserved");
    writeFileSync(join(dir, "dup.md"), "---\nmode: agent\n---\nfirst");
    writeFileSync(join(dir, "dup.MD"), "---\nmode: agent\n---\nsecond");
    const invalid = await loadPersonas(dir);
    assert.deepEqual(invalid.personas.map((persona) => persona.name), ["dup"]);
    assert.ok(invalid.errors.some((error) => error.startsWith(".md: ")), invalid.errors.join("\n"));
    assert.ok(invalid.errors.some((error) => error.includes("reserved: none")), invalid.errors.join("\n"));
    assert.ok(invalid.errors.some((error) => error.includes("duplicate persona name: dup")), invalid.errors.join("\n"));

    const file = join(dir, "bad.md");
    writeFileSync(file, "---\nmode: agent\n---\nwrite");
    chmodSync(file, 0o000);
    const denied = await loadPersonas(dir);
    assert.ok(denied.errors.some((error) => error.startsWith("bad.md: EACCES")), denied.errors.join("\n"));
    chmodSync(file, 0o644);
    const recovered = await loadPersonas(dir);
    assert.ok(recovered.personas.some((persona) => persona.name === "bad"));
    assert.ok(!recovered.errors.some((error) => error.startsWith("bad.md:")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restricted bash uses a positive vetted command table and rejects execution-capable arguments", () => {
  for (const name of ["sed", "git", "tar", "ssh", "let", "mapfile", "readarray", "compgen", "test", "make", "npx", "rg", "python3.12"]) {
    assert.throws(() => parseCapabilities(`bash(${name})`), name);
  }
  for (const name of ["find", "sort", "printf", "ls", "grep", "echo", "cat"]) {
    assert.doesNotThrow(() => parseCapabilities(`bash(${name})`), name);
  }
  for (const [command, allowed] of [
    ["find . -exec touch /tmp/x \\;", ["find"]],
    ["find . -execdir touch /tmp/x \\;", ["find"]],
    ["find . -ok touch /tmp/x \\;", ["find"]],
    ["find . -okdir touch /tmp/x \\;", ["find"]],
    ["sort --compress-program=sh input", ["sort"]],
    ["sort --comp=sh input", ["sort"]],
    ["printf -v 'a[$(touch /tmp/x)]' x", ["printf"]],
    ["printf -vfoo x", ["printf"]],
    ["sed '1e touch /tmp/x' input", ["sed"]],
    ["git -c alias.pwn='!sh -c x' pwn", ["git"]],
    ["tar --checkpoint-action=exec='touch /tmp/x' -cf out.tar input", ["tar"]],
    ["ssh -o ProxyCommand='touch /tmp/x' host", ["ssh"]],
    ["let 'a[$(touch /tmp/x)]'", ["let"]],
    ["mapfile -C 'touch /tmp/x' -c 1", ["mapfile"]],
    ["compgen -C touch", ["compgen"]],
    ["test -v 'a[$(touch /tmp/x)]'", ["test"]],
    ["ls *", ["ls"]],
    ["echo *", ["echo"]],
    ["echo ~", ["echo"]],
  ] as const) {
    assert.ok(checkBash(command, [...allowed]), command);
  }
  for (const command of [
    "find . -maxdepth 0",
    "sort input",
    "printf '%s\\n' hello",
    "printf '%s' -v",
    "printf -- -v",
    "ls -la | grep 'hello world'",
    "echo '*'",
    "echo \\*",
  ]) {
    assert.equal(checkBash(command, command.startsWith("sort") ? ["sort"] : command.startsWith("printf") ? ["printf"] : command.startsWith("find") ? ["find"] : command.startsWith("ls") ? ["ls", "grep"] : ["echo"]), undefined, command);
  }
});

test("capability prompts reflect the effective tool set after composition filters", () => {
  const capabilities = parseCapabilities("read bash(echo) delegate");
  assert.match(capabilityPrompt(capabilities), /allowed tools: read, bash, delegate\./);
  const filtered = capabilityPrompt(capabilities, ["read", "bash"]);
  assert.match(filtered, /allowed tools: read, bash\./);
  assert.doesNotMatch(filtered, /delegate/);
  assert.match(filtered, /bash accepts only these vetted commands: echo\./);
  const noBash = capabilityPrompt(capabilities, ["read"]);
  assert.match(noBash, /allowed tools: read\./);
  assert.doesNotMatch(noBash, /bash accepts/);
  assert.equal(capabilityPrompt(capabilities, []), "no tools are allowed.");
});
