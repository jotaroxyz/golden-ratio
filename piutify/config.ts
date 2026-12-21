import {statSync} from "node:fs";
import {configPath, defineConfigSection, readSectionSnapshotSync, updateSection, type ConfigSection} from "../config.ts";
import {isRecord} from "../util.ts";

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
  serialize: (value) => ({ ...value }),
};
defineConfigSection("piutify", piutifyConfigSchema);

const configSignature = (path: string): string | undefined => {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

export class PiutifyConfigStore {
  private value = piutifyConfigSchema.parse(undefined);
  private errorMessage = "";
  private path?: string;
  private signature?: string;
  private loaded = false;

  constructor(private readonly notifyError?: (error: unknown) => void) {}

  /** Last loaded value for render and input hot paths; refreshed by get(), load(), updates, and the session cadence. */
  cached = (): PiutifyConfig => this.value;

  private refresh(): void {
    const path = configPath();
    const signature = configSignature(path);
    if (this.loaded && this.path === path && this.signature === signature) return;
    this.value = readSectionSnapshotSync("piutify").value;
    this.path = path;
    this.signature = signature;
    this.loaded = true;
  }

  /** Live read through the shared config snapshot: external edits are visible without a restart. */
  get(): PiutifyConfig {
    try {
      this.refresh();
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

  load(): Promise<void> { this.refresh(); return Promise.resolve(); }
  async set(patch: Partial<PiutifyConfig>): Promise<void> {
    this.value = await updateSection("piutify", patch);
    this.loaded = false;
  }
}
