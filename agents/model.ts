import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

const THINKING_LEVELS: Record<ThinkingLevel, true> = {
  off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true,
};

export const THINKING_LEVEL_OPTIONS = Object.keys(THINKING_LEVELS) as ThinkingLevel[];

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return Object.hasOwn(THINKING_LEVELS, value);
}

export type ChatModel = ReturnType<ModelRegistry["getAll"]>[number];

export function modelReference(model: Pick<ChatModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function resolveModel(registry: ModelRegistry, reference: string): ChatModel {
  const text = reference.trim();
  if (!text) throw new Error("model must not be blank");
  const lower = text.toLowerCase();
  const candidates = registry.getAll().filter((model) =>
    model.id.toLowerCase() === lower || modelReference(model).toLowerCase() === lower);
  if (!candidates.length) throw new Error(`unknown model: ${reference}`);
  const usable = candidates.filter((model) => registry.hasConfiguredAuth(model));
  const named = candidates.find((model) => modelReference(model).toLowerCase() === lower);
  if (named && (usable.length === 0 || usable.includes(named))) return named;
  if (usable.length === 1) return usable[0]!;
  if (usable.length === 0 && candidates.length === 1) return candidates[0]!;
  throw new Error(`ambiguous model: ${reference} (${(usable.length ? usable : candidates).map(modelReference).join(", ")})`);
}
