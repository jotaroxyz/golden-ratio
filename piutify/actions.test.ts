import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { PiutifyActions } from "./session-service.ts";

type ThinkingModel = Partial<Pick<Model<never>, "reasoning" | "thinkingLevelMap">>;

function setup(model: ExtensionContext["model"], selection?: string) {
  let offered: { title: string; options: string[] } | undefined;
  const set: string[] = [];
  const ctx = {
    model,
    ui: {
      select: async (title: string, options: string[]) => {
        offered = { title, options };
        return selection;
      },
    },
  } as unknown as ExtensionContext;
  const token = { key: `session-${String(ctx.model?.id)}`, generation: 1 };
  const actions = new PiutifyActions({
    pi: { setThinkingLevel: (level: string) => { set.push(level); } } as unknown as ExtensionAPI,
    projects: {} as never,
    session: { identity: () => token, isCurrent: () => true },
  });
  return {
    run: async () => {
      await actions.perform({ type: "thinking" }, ctx);
      return { offered, set };
    },
  };
}

const model = (value: ThinkingModel) => value as unknown as ExtensionContext["model"];

test("thinking action offers only the current model's supported levels", async () => {
  const nonReasoning = await setup(model({ reasoning: false }), "off").run();
  assert.deepEqual(nonReasoning.offered, { title: "thinking", options: ["off"] });
  assert.deepEqual(nonReasoning.set, ["off"]);

  const base = await setup(model({ reasoning: true }), "high").run();
  assert.deepEqual(base.offered, { title: "thinking", options: ["off", "minimal", "low", "medium", "high"] });
  assert.deepEqual(base.set, ["high"]);

  const extended = await setup(model({
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  }), "max").run();
  assert.deepEqual(extended.offered, {
    title: "thinking",
    options: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(extended.set, ["max"]);

  const partial = await setup(model({
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: null },
  }), "xhigh").run();
  assert.deepEqual(partial.offered, {
    title: "thinking",
    options: ["off", "low", "medium", "high", "xhigh"],
  });
  assert.deepEqual(partial.set, ["xhigh"]);
});

test("thinking action falls back to every host level when no model is selected", async () => {
  const result = await setup(undefined, "xhigh").run();
  assert.deepEqual(result.offered, {
    title: "thinking",
    options: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(result.set, ["xhigh"]);
});

test("thinking action ignores cancelled or unknown selections", async () => {
  for (const selection of [undefined, "not-a-level"]) {
    const result = await setup(model({ reasoning: true }), selection).run();
    assert.deepEqual(result.offered?.options, ["off", "minimal", "low", "medium", "high"]);
    assert.deepEqual(result.set, []);
  }
});
