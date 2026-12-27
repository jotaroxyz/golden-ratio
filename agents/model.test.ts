import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVEL_OPTIONS, isThinkingLevel, modelReference, resolveModel, type ChatModel } from "./model.ts";

const model = (provider: string, id: string): ChatModel => ({ provider, id }) as ChatModel;

function registry(models: ChatModel[], authenticated: ChatModel[] = []): ModelRegistry {
  const configured = new Set(authenticated);
  return {
    getAll: () => models,
    hasConfiguredAuth: (candidate: ChatModel) => configured.has(candidate),
  } as unknown as ModelRegistry;
}

test("thinking level options and guards are exact", () => {
  assert.deepEqual(THINKING_LEVEL_OPTIONS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  for (const level of THINKING_LEVEL_OPTIONS) assert.equal(isThinkingLevel(level), true);
  for (const value of ["", "High", "loud", "toString", "__proto__"]) assert.equal(isThinkingLevel(value), false);
});

test("model references resolve by id or provider/id with auth preference", () => {
  const alpha = model("fixture", "alpha");
  const beta = model("other", "beta");
  const duplicate = model("other", "alpha");
  assert.equal(modelReference(alpha), "fixture/alpha");
  const both = registry([alpha, beta], [alpha]);
  assert.equal(resolveModel(both, "  ALPHA  "), alpha);
  assert.equal(resolveModel(both, "Fixture/Alpha"), alpha);
  assert.equal(resolveModel(both, "other/beta"), beta);
  assert.equal(resolveModel(registry([alpha, beta], [alpha]), "beta"), beta, "an unambiguous unauthenticated model still resolves");
  assert.equal(resolveModel(registry([alpha, beta]), "other/beta"), beta);
  assert.equal(resolveModel(registry([duplicate, alpha], [alpha]), "alpha"), alpha, "configured auth wins among id matches");
  assert.equal(resolveModel(registry([duplicate, alpha]), "fixture/alpha"), alpha, "explicit provider/id selects the named model");
  assert.throws(() => resolveModel(both, "   "), /model must not be blank/);
  assert.throws(() => resolveModel(both, "missing"), /unknown model: missing/);
  assert.throws(() => resolveModel(registry([duplicate, alpha]), "alpha"), /ambiguous model: alpha \(other\/alpha, fixture\/alpha\)/);
});
