import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { BuildSystemPromptOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectPromptInputs, usePromptPipeline } from "./prompt.ts";
import { PERSONA_SECTION, personaPromptSection } from "./agents/policy.ts";
import { parsePersona } from "./agents/personas.ts";

/** One ExtensionAPI wrapper: its `events` object is per extension, like pi's loader. */
function extensionApi(emitter: EventEmitter, initial: string[] = ["read"]): ExtensionAPI {
  let active = [...initial];
  return {
    events: {
      emit: (channel: string, data: unknown) => { emitter.emit(channel, data); },
      on: (channel: string, handler: (data: unknown) => void) => {
        const listener = (data: unknown) => handler(data);
        emitter.on(channel, listener);
        return () => { emitter.off(channel, listener); };
      },
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      emitter.on(event, handler);
      return () => { emitter.off(event, handler); };
    },
    getActiveTools: () => [...active],
    setActiveTools: (tools: string[]) => { active = [...tools]; },
  } as unknown as ExtensionAPI;
}

const baseOptions = () => ({ cwd: "/unused", sections: {}, selectedTools: ["read"] }) as unknown as BuildSystemPromptOptions;

test("prompt pipeline state is shared by extension APIs on one event bus and isolated across buses", () => {
  const writer = parsePersona("writer", "---\ntools: read\n---\nWRITER_PERSONA");
  const sharedEmitter = new EventEmitter();
  const agentsApi = extensionApi(sharedEmitter);
  const previewApi = extensionApi(sharedEmitter);
  assert.notEqual(agentsApi.events, previewApi.events, "wrappers must not rely on events object identity");

  usePromptPipeline(agentsApi).setPersona(() => ({ persona: writer }));
  const preview = collectPromptInputs(previewApi, baseOptions());
  assert.equal(preview.sections[PERSONA_SECTION], personaPromptSection(writer));

  const other = collectPromptInputs(extensionApi(new EventEmitter()), baseOptions());
  assert.equal(other.sections[PERSONA_SECTION], undefined);
});

test("disposing a shared pipeline releases request hooks after the last consumer", () => {
  const sharedEmitter = new EventEmitter();
  const firstApi = extensionApi(sharedEmitter);
  const secondApi = extensionApi(sharedEmitter);
  const first = usePromptPipeline(firstApi);
  const second = usePromptPipeline(secondApi);
  first.setProfile({ load: () => ({ disabledTools: [] }) });
  assert.equal(sharedEmitter.listenerCount("before_agent_start"), 1);
  assert.equal(sharedEmitter.listenerCount("context_with_system"), 1);
  assert.equal(sharedEmitter.listenerCount("tool_call"), 1);
  assert.equal(sharedEmitter.listenerCount("golden-ratio:prompt-pipeline"), 1);

  first.dispose();
  assert.equal(sharedEmitter.listenerCount("before_agent_start"), 1, "a remaining consumer keeps the shared hooks");
  assert.equal(sharedEmitter.listenerCount("golden-ratio:prompt-pipeline"), 1);

  second.dispose();
  assert.equal(sharedEmitter.listenerCount("before_agent_start"), 0);
  assert.equal(sharedEmitter.listenerCount("context_with_system"), 0);
  assert.equal(sharedEmitter.listenerCount("tool_call"), 0);
  assert.equal(sharedEmitter.listenerCount("golden-ratio:prompt-pipeline"), 0);

  const fresh = usePromptPipeline(firstApi);
  assert.equal(sharedEmitter.listenerCount("before_agent_start"), 1, "a later consumer installs fresh hooks");
  assert.equal(sharedEmitter.listenerCount("golden-ratio:prompt-pipeline"), 1);
  fresh.dispose();
  assert.equal(sharedEmitter.listenerCount("before_agent_start"), 0);
});
