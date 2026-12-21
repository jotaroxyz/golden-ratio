import { defineConfigSection, readSection, readSectionSnapshotSync, updateSection, type ConfigSection } from "../config.ts";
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
const bool = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;

export function parseConversationWidth(value: string): number {
  const width = Number(value);
  if (!validWidth(width)) throw new Error("conversation width must be a positive whole number of columns");
  return width;
}

export const piutifyConfigSchema: ConfigSection<PiutifyConfig> = {
  parse(value) {
    const stored = isRecord(value) ? value : {};
    return {
      sidebar: bool(stored.sidebar, defaults.sidebar),
      centerConversation: bool(stored.centerConversation, defaults.centerConversation),
      conversationWidth: validWidth(stored.conversationWidth) ? stored.conversationWidth : defaults.conversationWidth,
      minimalPrompt: bool(stored.minimalPrompt, defaults.minimalPrompt),
      toolPreviews: bool(stored.toolPreviews, defaults.toolPreviews),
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
  private value: PiutifyConfig = piutifyConfigSchema.parse(undefined);
  private errorMessage = "";

  constructor(private readonly notifyError?: (error: unknown) => void) {}

  /** Last loaded value for render and input hot paths; refreshed by get(), load(), updates, and the session cadence. */
  cached(): PiutifyConfig {
    return this.value;
  }

  /** Live read through the shared config snapshot: external edits are visible without a restart. */
  get(): PiutifyConfig {
    try {
      this.value = readSectionSnapshotSync("piutify").value;
      this.errorMessage = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.errorMessage) {
        this.errorMessage = message;
        this.notifyError?.(error);
      }
    }
    return this.value;
  }

  async load(): Promise<void> {
    this.value = await readSection("piutify");
  }

  async setSidebar(enabled: boolean): Promise<void> {
    this.value = await updateSection("piutify", { sidebar: enabled });
  }

  async setConversation(patch: Partial<Pick<PiutifyConfig, "centerConversation" | "conversationWidth">>): Promise<void> {
    this.value = await updateSection("piutify", patch);
  }

  async setMinimalPrompt(enabled: boolean): Promise<void> {
    this.value = await updateSection("piutify", { minimalPrompt: enabled });
  }

  async setToolPreviews(enabled: boolean): Promise<void> {
    this.value = await updateSection("piutify", { toolPreviews: enabled });
  }
}
