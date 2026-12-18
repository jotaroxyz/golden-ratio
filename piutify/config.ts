import { defineConfigSection, readSection, updateSection, type ConfigSection } from "../config.ts";
import { isRecord } from "../util.ts";

export interface PiutifyConfig {
  sidebar: boolean;
  centerConversation: boolean;
  conversationWidth: number;
  minimalPrompt: boolean;
  toolPreviews: boolean;
}

const defaults: PiutifyConfig = { sidebar: false, centerConversation: false, conversationWidth: 100, minimalPrompt: true, toolPreviews: true };
const validWidth = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function parseConversationWidth(value: string): number {
  const width = Number(value);
  if (!validWidth(width)) throw new Error("conversation width must be a positive whole number of columns");
  return width;
}

export const piutifyConfigSchema: ConfigSection<PiutifyConfig> = {
  parse(value) {
    const stored = isRecord(value) ? value : {};
    return {
      sidebar: typeof stored.sidebar === "boolean" ? stored.sidebar : defaults.sidebar,
      centerConversation: typeof stored.centerConversation === "boolean" ? stored.centerConversation : defaults.centerConversation,
      conversationWidth: validWidth(stored.conversationWidth) ? stored.conversationWidth : defaults.conversationWidth,
      minimalPrompt: typeof stored.minimalPrompt === "boolean" ? stored.minimalPrompt : defaults.minimalPrompt,
      toolPreviews: typeof stored.toolPreviews === "boolean" ? stored.toolPreviews : defaults.toolPreviews,
    };
  },
  serialize: (value) => ({
    sidebar: value.sidebar,
    centerConversation: value.centerConversation,
    conversationWidth: value.conversationWidth,
    minimalPrompt: value.minimalPrompt,
    toolPreviews: value.toolPreviews,
  }),
};
defineConfigSection("piutify", piutifyConfigSchema);

export class PiutifyConfigStore {
  private value: PiutifyConfig = { ...defaults };

  get(): PiutifyConfig {
    return this.value;
  }

  async load(): Promise<void> {
    this.value = await readSection("piutify");
  }

  async setSidebar(enabled: boolean): Promise<void> {
    this.value.sidebar = enabled;
    await updateSection("piutify", { sidebar: enabled });
  }

  async setConversation(patch: Partial<Pick<PiutifyConfig, "centerConversation" | "conversationWidth">>): Promise<void> {
    await updateSection("piutify", patch);
    Object.assign(this.value, patch);
  }

  async toggleMinimalPrompt(): Promise<void> {
    this.value.minimalPrompt = !this.value.minimalPrompt;
    await updateSection("piutify", { minimalPrompt: this.value.minimalPrompt });
  }

  async toggleToolPreviews(): Promise<void> {
    this.value.toolPreviews = !this.value.toolPreviews;
    await updateSection("piutify", { toolPreviews: this.value.toolPreviews });
  }
}
