import type { Component, StackEntry } from "@earendil-works/pi-tui";

/** native TUI children ordered transcript, pending, status, prompt dock, editor, below, footer. */
export const TUI_CHILD_COUNT = 7;
export const TRANSCRIPT_CHILD = 0;
export const PROMPT_DOCK_CHILD = 3;
export const EDITOR_CHILD = 4;

export const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

export type LayoutNode = { type: string; gap?: number; entries?: readonly StackEntry[]; component?: Component };

export function describe(component: Component): LayoutNode | undefined {
  const read = (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE];
  return typeof read === "function" ? read.call(component) : undefined;
}
