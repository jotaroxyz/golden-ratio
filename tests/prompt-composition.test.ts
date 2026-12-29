import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isolated } from "./isolate.ts";
import { beforeAgentStart, promptConfig, promptHost } from "./prompt-fixtures.ts";
import agentsExtension from "../agents/index.ts";
import { loadPersonas, parsePersona } from "../agents/personas.ts";
import { PERSONA_SECTION, SUBAGENTS_SECTION, personaPromptSection } from "../agents/policy.ts";
import { updateSection } from "../config.ts";
import { usePromptPipeline, type PromptInputs } from "../prompt.ts";
import systemPromptExtension from "../system-prompt/index.ts";

test("persona and system-prompt profile composition matches across subsystem init order and keeps one active-tool owner", async () => {
  await isolated("golden-ratio-seams-prompt-", async (root) => {
    const agentsDir = join(root, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(agentsDir, "writer.md"), "---\nmode: agent\ntools: read bash write delegate\n---\nWRITER_PERSONA\n");
    await writeFile(join(agentsDir, "child.md"), "---\nmode: subagent\ndescription: CHILD_DESC\n---\nCHILD_PERSONA\n");
    const config = promptConfig(["write"]);
    await updateSection("system-prompt", () => ({ config, history: [] }));
    const { personas } = await loadPersonas(agentsDir);
    const writer = personas.find((persona) => persona.name === "writer");
    assert.ok(writer);
    const summaries: Record<string, unknown> = {};
    for (const order of ["agents-first", "system-prompt-first"] as const) {
      const host = promptHost(root, ["read", "bash", "write", "delegate", "edit"]);
      if (order === "agents-first") {
        agentsExtension(host.pi);
        systemPromptExtension(host.pi);
      } else {
        systemPromptExtension(host.pi);
        agentsExtension(host.pi);
      }
      const personaCommand = host.commands.get("persona");
      assert.ok(personaCommand);
      await personaCommand.handler("writer", host.context);
      const options = { cwd: root, sections: {}, selectedTools: ["read", "bash", "write", "delegate"] } as unknown as PromptInputs;
      await beforeAgentStart(host.events, options, host.context);
      assert.deepEqual(host.notifications, []);
      assert.equal(options.sections[PERSONA_SECTION], personaPromptSection(writer, undefined, ["read", "bash", "delegate"]));
      assert.doesNotMatch(options.sections[PERSONA_SECTION], /\bwrite\b/, "disabled tools are not advertised by the persona");
      assert.equal(options.sections[SUBAGENTS_SECTION], "child: CHILD_DESC");
      assert.deepEqual(options.selectedTools, ["read", "bash", "write", "delegate"]);
      assert.deepEqual(host.pushed, [["read", "bash", "write", "delegate"]]);
      assert.deepEqual(host.active(), ["read", "bash", "write", "delegate"]);
      summaries[order] = {
        sections: { ...options.sections },
        selectedTools: [...options.selectedTools],
        active: host.active(),
        pushed: host.pushed,
        entries: host.entries,
        notifications: host.notifications,
      };
    }
    assert.deepEqual(summaries["agents-first"], summaries["system-prompt-first"]);
  });
});

test("prompt assembly pushes the persona-owned active loadout and leaves host tools alone when the profile narrows it", async () => {
  const host = promptHost("/unused", ["read", "write"]);
  const writer = parsePersona("writer", "---\ntools: read bash\n---\nWRITER_PERSONA");
  usePromptPipeline(host.pi).setPersona(() => ({ persona: writer }));
  const options = { cwd: "/unused", sections: {}, selectedTools: ["read", "write"] } as unknown as PromptInputs;
  await beforeAgentStart(host.events, options, host.context);
  assert.equal(options.sections[PERSONA_SECTION], personaPromptSection(writer));
  assert.deepEqual(options.selectedTools, ["read", "bash"]);
  assert.deepEqual(host.pushed, [["read", "bash"]]);
  assert.deepEqual(host.active(), ["read", "bash"]);

  usePromptPipeline(host.pi).setProfile({ load: async () => ({ disabledTools: ["bash"] }) });
  const narrowed = { cwd: "/unused", sections: {}, selectedTools: ["read", "bash"] } as unknown as PromptInputs;
  await beforeAgentStart(host.events, narrowed, host.context);
  assert.equal(narrowed.sections[PERSONA_SECTION], personaPromptSection(writer, undefined, ["read"]));
  assert.doesNotMatch(narrowed.sections[PERSONA_SECTION], /bash accepts/);
  assert.deepEqual(narrowed.selectedTools, ["read", "bash"]);
  assert.deepEqual(host.pushed, [["read", "bash"]], "the profile filter must not rewrite the persona-owned active loadout");
  assert.deepEqual(host.active(), ["read", "bash"]);
});
