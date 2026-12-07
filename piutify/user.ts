import { UserMessageComponent, type SessionEntry, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type DefaultTextStyle } from "@earendil-works/pi-tui";

class UserPrompt implements Component {
  private source?: readonly string[];
  private width?: number;
  private lines: string[] = [];

  constructor(private readonly markdown: Markdown, private readonly iteration: number, private readonly getTheme: () => Theme) {}

  render(width: number): string[] {
    width = Math.max(0, Math.floor(width));
    if (!width) return [];
    const label = `${this.iteration}> `;
    const prefixWidth = Math.min(label.length, Math.max(0, width - 1));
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
  }

  invalidate(): void { this.source = undefined; this.markdown.invalidate(); }
}

// pi exposes no user-message renderer; retain its Markdown transforms and terminal zones.
export function installUserPrompts(getTheme: () => Theme, getBranch: () => readonly SessionEntry[]): () => void {
  const prototype = UserMessageComponent.prototype as unknown as { rebuild(this: UserMessageComponent): void };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
  const original = prototype.rebuild;
  const iterations = new WeakMap<UserMessageComponent, number>();
  const replacement: typeof original = function () {
    original.call(this);
    const markdown = this.children[0];
    if (!(markdown instanceof Markdown)) return;
    let iteration = iterations.get(this);
    if (iteration === undefined) {
      const { messageId } = this as unknown as { messageId?: string };
      const prompts = getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user");
      const index = prompts.findIndex((entry) => entry.id === messageId);
      // live user components are constructed at message_start, before persistence at message_end.
      iteration = index < 0 ? prompts.length + 1 : index + 1;
      iterations.set(this, iteration);
    }
    const native = markdown as unknown as { paddingX: number; paddingY: number; defaultTextStyle?: DefaultTextStyle };
    native.paddingX = native.paddingY = 0;
    if (native.defaultTextStyle) native.defaultTextStyle.bgColor = undefined;
    markdown.invalidate();
    this.clear();
    this.addChild(new UserPrompt(markdown, iteration, getTheme));
  };
  prototype.rebuild = replacement;
  return () => { if (prototype.rebuild === replacement) prototype.rebuild = original; };
}
