import type { EditorState, PromptConfig, PromptProfile, PromptSnapshot, RevisionSummary } from "./model.ts";

type Engine = typeof import("./engine.js");
export type Composition = ReturnType<Engine["compose"]>;
export type DocumentTask = "Load" | "Refresh" | "Save" | "Reload" | "Recovery";
export type Task = DocumentTask | "Import" | "Copy" | "Variable";
export type Failure = { task: Task; message: string; retry: (() => unknown) | null };
export type Dialog = { title: string; confirm?: string } & (
  { value: string; message?: never } | { message: string; value?: never }
);
export type ElementOptions<Tag extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[Tag]> & {
  attrs?: Record<string, string>;
  on?: Partial<{ [Event in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[Event]) => unknown }>;
};
export interface Elements extends
  Record<"editor", HTMLTextAreaElement>,
  Record<"block-name" | "block-search" | "dialog-name" | "find" | "replace" | "variable-name" | "variable-value" | "find-case" | "import-file" | "include-new" | "interpolate" | "show-lines" | "wrap", HTMLInputElement>,
  Record<"profile" | "prompt-view" | "diff-base", HTMLSelectElement>,
  Record<"view-sent", HTMLOptionElement>,
  Record<"controls", HTMLFieldSetElement>,
  Record<"context-meter", HTMLProgressElement>,
  Record<"editor-options" | "action-dialog", HTMLDialogElement>,
  Record<"profile-menu", HTMLDetailsElement>,
  Record<"add-block" | "block-edit" | "block-live" | "block-off" | "copy-prompt" | "delete-block" | "dialog-cancel" | "dialog-confirm" | "duplicate-block" | "editor-settings" | "empty-add" | "find-close" | "find-next" | "find-prev" | "find-toggle" | "keep-draft" | "load-retry" | "mode-blocks" | "mode-raw" | "move-down" | "move-up" | "options-close" | "pi-default" | "profile-delete" | "profile-duplicate" | "profile-export" | "profile-import" | "profile-new" | "profile-rename" | "prompt-export" | "redo" | "reload-remote" | "replace-all" | "replace-one" | "retry" | "save" | "tab-changes" | "tab-preview" | "tab-sources" | "tab-versions" | "toggle-nav" | "undo" | "variable-add", HTMLButtonElement>,
  Record<"app" | "block-controls" | "block-heading" | "block-kind" | "block-list" | "block-origin" | "composer" | "composition-stats" | "composition-warnings" | "conflict" | "context-label" | "contribution" | "cursor" | "custom-variables" | "disabled-tools" | "dialog-form" | "dialog-message" | "dialog-title" | "diff-output" | "diff-summary" | "editor-empty" | "editor-size" | "editor-surface" | "feedback-bar" | "find-bar" | "find-count" | "gutter" | "line-numbers" | "load-gate" | "load-status" | "navigator" | "no-blocks" | "options-error" | "panel-changes" | "panel-preview" | "panel-sources" | "panel-versions" | "preview-output" | "prompt-state" | "prompt-toolbar" | "raw-heading" | "selection-count" | "snapshot-meta" | "source-list" | "status" | "token-total" | "variable-chips" | "version-list", HTMLElement> {}
export type ElementId = keyof Elements;
export type { EditorState, PromptConfig, PromptProfile, PromptSnapshot, RevisionSummary };

// the page assembler places the shared engine before the browser client.
declare global {
  const parseProfile: Engine["parseProfile"];
  const parseConfig: Engine["parseConfig"];
  const compose: Engine["compose"];
  const resolveBlocks: Engine["resolveBlocks"];
  const estimateTokens: Engine["estimateTokens"];
  const highlight: Engine["highlight"];
  const diffLines: Engine["diffLines"];
}
