import type { SessionEntry, Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {Markdown, stripTerminalSequences, truncateToWidth, visibleWidth, type Component} from "@earendil-works/pi-tui";
import {patchUserMessageRebuild, resetUserMarkdownStyle, userMessageId} from "../host.ts";
import {attempt, bestEffort, columns} from "./support.ts";

class UserPrompt implements Component {
  private cache?: { source: readonly string[]; width: number; lines: string[] };
  private lines: string[] = [];

  constructor(
    private readonly markdown: Markdown, private readonly iteration: number, private readonly getTheme: () => Theme,
  ) {}

  render(width: number): string[] {
    width = columns(width);
    if (!width) return [];
    const label = `${this.iteration}> `;
    const prefixWidth = Math.min(label.length, Math.max(0, width - 1));
    return attempt(() => {
      const source = this.markdown.render(width - prefixWidth);
      if (this.cache?.source !== source || this.cache.width !== width) {
        const blockWidth = source.reduce((max, line) => Math.max(max, prefixWidth + visibleWidth(stripTerminalSequences(line).trimEnd())), 0);
        const margin = " ".repeat(Math.max(0, Math.floor((width - blockWidth) / 2)));
        const lines = source.map((line, index) => truncateToWidth(margin + (index === 0 ? this.getTheme().fg("success", label.slice(0, prefixWidth))
          : " ".repeat(prefixWidth)) + line, width, ""));
        this.lines = (this.cache = { source, width, lines }).lines;
      }
      return this.cache.lines;
    }, this.lines);
  }

  invalidate(): void {
    // keep the last valid prompt lines.
    this.cache = undefined;
    bestEffort(() => this.markdown.invalidate());
  }
}

const scopedIterations: (() => number | undefined)[] = [];

export function withUserPromptIterations<T>(iterations: Iterable<number>, render: () => T): T {
  const queue = [...iterations][Symbol.iterator]();
  scopedIterations.push(() => {
    const next = queue.next();
    return next.done ? undefined : next.value;
  });
  try {
    return render();
  } finally {
    scopedIterations.pop();
  }
}

// pi exposes no user-message renderer; retain its Markdown transforms and terminal zones.
export function installUserPrompts(getTheme: () => Theme, getBranch: () => readonly SessionEntry[]): () => void {
  const iterations = new WeakMap<UserMessageComponent, number>();
  return patchUserMessageRebuild((component, original) => {
    original();
    // leave the last component state rather than crashing the host.
    bestEffort(() => {
      const markdown = component.children[0];
      if (!(markdown instanceof Markdown)) return;
      let iteration = iterations.get(component);
      if (iteration === undefined) {
        iteration = scopedIterations.at(-1)?.();
        if (iteration === undefined) {
          const messageId = userMessageId(component);
          const prompts = getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user");
          const index = messageId === undefined ? -1 : prompts.findIndex((entry) => entry.id === messageId);
          // live user components are constructed at message_start, before persistence at message_end.
          iteration = index < 0 ? prompts.length + 1 : index + 1;
        }
        iterations.set(component, iteration);
      }
      resetUserMarkdownStyle(markdown);
      markdown.invalidate();
      component.clear();
      component.addChild(new UserPrompt(markdown, iteration, getTheme));
    });
  });
}
