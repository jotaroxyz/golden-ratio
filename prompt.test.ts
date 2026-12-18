import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { BuildSystemPromptOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectPromptInputs, usePromptPipeline } from "./prompt.ts";
import { PERSONA_SECTION, personaPromptSection } from "./agents/policy.ts";
import { parsePersona } from "./agents/personas.ts";

/** One ExtensionAPI wrapper: its `events` object is per extension, like pi's loader. */
function extensionApi(emitter: EventEmitter): ExtensionAPI {
  let active = ["read"];
  return {
    events: {
      emit: (channel: string, data: unknown) => { emitter.emit(channel, data); },
      on: (channel: string, handler: (data: unknown) => void) => {
        const listener = (data: unknown) => handler(data);
        emitter.on(channel, listener);
        return () => { emitter.off(channel, listener); };
      },
    },
    on: () => () => {},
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
