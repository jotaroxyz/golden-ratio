import type { SessionEntry, Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { patchUserMessageRebuild, resetUserMarkdownStyle, userMessageId } from "../host.ts";

class UserPrompt implements Component {
  private source?: readonly string[];
  private width?: number;
  private lines: string[] = [];

  constructor(private readonly markdown: Markdown, private readonly iteration: number, private readonly getTheme: () => Theme) {}

  render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (!width) return [];
    const label = `${this.iteration}> `;
    const prefixWidth = Math.min(label.length, Math.max(0, width - 1));
    try {
      const source = this.markdown.render(width - prefixWidth);
      if (source !== this.source || width !== this.width) {
        this.source = source;
        this.width = width;
        const blockWidth = source.reduce((max, line) => Math.max(max, prefixWidth + visibleWidth(stripTerminalSequences(line).trimEnd())), 0);
        const margin = " ".repeat(Math.max(0, Math.floor((width - blockWidth) / 2)));
        this.lines = source.map((line, index) => {
          const prefix = index === 0 ? this.getTheme().fg("success", label.slice(0, prefixWidth)) : " ".repeat(prefixWidth);
          return truncateToWidth(margin + prefix + line, width, "");
        });
      }
      return this.lines;
    } catch {
      return this.lines;
    }
  }

  invalidate(): void {
    this.source = undefined;
    try { this.markdown.invalidate(); } catch { /* keep the last valid prompt lines. */ }
  }
}

// pi exposes no user-message renderer; retain its Markdown transforms and terminal zones.
export function installUserPrompts(getTheme: () => Theme, getBranch: () => readonly SessionEntry[]): () => void {
  const iterations = new WeakMap<UserMessageComponent, number>();
  return patchUserMessageRebuild((component, original) => {
    original();
    try {
      const markdown = component.children[0];
      if (!(markdown instanceof Markdown)) return;
      let iteration = iterations.get(component);
      if (iteration === undefined) {
        const messageId = userMessageId(component);
        const prompts = getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user");
        const index = prompts.findIndex((entry) => entry.id === messageId);
        // live user components are constructed at message_start, before persistence at message_end.
        iteration = index < 0 ? prompts.length + 1 : index + 1;
        iterations.set(component, iteration);
      }
      resetUserMarkdownStyle(markdown);
      markdown.invalidate();
      component.clear();
      component.addChild(new UserPrompt(markdown, iteration, getTheme));
    } catch { /* leave the last component state rather than crashing the host. */ }
  });
}
