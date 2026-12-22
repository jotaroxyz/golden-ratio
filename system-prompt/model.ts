export type DiffLine = { type: "same" | "remove" | "add"; text: string };

export interface PromptBlock {
  id: string;
  name: string;
  source: string | null;
  enabled: boolean;
  text: string | null;
}

export interface PromptProfile {
  id: string;
  name: string;
  mode: "blocks" | "raw";
  raw: string;
  blocks: PromptBlock[];
  includeNew: boolean;
  interpolate: boolean;
  variables: Record<string, string>;
  disabledTools: string[];
}

export interface PromptConfig {
  version: 2;
  enabled: boolean;
  active: string;
  profiles: PromptProfile[];
}

export interface PromptSource {
  id: string;
  name: string;
  kind: "pi" | "context" | "extension";
  text: string;
  paths: string[];
  suppressedBy?: string;
}

export interface PromptSnapshot {
  sources: PromptSource[];
  defaultPrompt: string;
  variables: Record<string, string>;
  cwd: string;
  model: string;
  provider: string;
  contextWindow: number;
  tools: string[];
  files: { path: string; content: string }[];
  skills: { name: string; description: string; filePath: string }[];
  toolSnippets?: Record<string, string>;
  toolGuidelines?: Record<string, string[]>;
  promptGuidelines?: string[];
  capturedAt: string;
}

export interface RevisionSummary {
  id: string;
  at: string;
  name: string;
}

export interface PromptDocument {
  config: PromptConfig;
  revision: string;
  history: RevisionSummary[];
}

export interface EditorState extends PromptDocument {
  snapshot: PromptSnapshot;
  applied: { at: string; profile: string | null; prompt: string } | null;
}
