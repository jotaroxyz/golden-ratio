import type { SessionEntry, Theme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {Markdown, stripTerminalSequences, truncateToWidth, visibleWidth, type Component} from "@earendil-works/pi-tui";
import {patchUserMessageRebuild, resetUserMarkdownStyle, userMessageId} from "../host.ts";
import {stripTerminalControls} from "../tui/text.ts";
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

interface PromptScope {
  next: () => number | undefined;
  last?: number;
}

const scopedIterations: PromptScope[] = [];

export function withUserPromptIterations<T>(iterations: Iterable<number>, render: () => T): T {
  const queue = [...iterations][Symbol.iterator]();
  const scope: PromptScope = {
    next: () => {
      const next = queue.next();
      return next.done ? undefined : next.value;
    },
  };
  scopedIterations.push(scope);
  try {
    return render();
  } finally {
    scopedIterations.pop();
  }
}

// pi exposes no user-message renderer; retain its Markdown transforms and terminal zones.
export function installUserPrompts(getTheme: () => Theme, getBranch: () => readonly SessionEntry[]): () => void {
  const iterations = new WeakMap<UserMessageComponent, number>();
  const adapted = new Set<WeakRef<UserMessageComponent>>();
  const tracked = new WeakSet<UserMessageComponent>();
  const track = (component: UserMessageComponent): void => {
    if (tracked.has(component)) return;
    tracked.add(component);
    adapted.add(new WeakRef(component));
  };
  const branchIterations = new Map<string, number>();
  const scanBranch = (): number => {
    const entries = getBranch();
    let prompts = 0;
    for (const entry of entries) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      prompts++;
      branchIterations.set(entry.id, prompts);
    }
    return prompts;
  };
  const uninstall = patchUserMessageRebuild((component, original) => {
    // Prompt text is untrusted terminal input; sanitize it before pi builds its Markdown component.
    const source: unknown = Reflect.get(component, "text");
    if (typeof source === "string") {
      const safe = stripTerminalControls(source);
      if (safe !== source) Reflect.set(component, "text", safe);
    }
    original();
    // leave the last component state rather than crashing the host.
    bestEffort(() => {
      const markdown = component.children[0];
      if (!(markdown instanceof Markdown)) return;
      let iteration = iterations.get(component);
      if (iteration === undefined) {
        const scope = scopedIterations.at(-1);
        if (scope) {
          iteration = scope.next() ?? ((scope.last ?? 0) + 1);
          scope.last = iteration;
          iterations.set(component, iteration);
        } else {
          const messageId = userMessageId(component);
          if (messageId !== undefined) {
            iteration = branchIterations.get(messageId);
            if (iteration === undefined) {
              scanBranch();
              iteration = branchIterations.get(messageId) ?? 1;
            }
          } else {
            iteration = scanBranch() + 1;
            iterations.set(component, iteration);
          }
        }
      }
      resetUserMarkdownStyle(markdown);
      markdown.invalidate();
      component.clear();
      component.addChild(new UserPrompt(markdown, iteration, getTheme));
      track(component);
    });
  });
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    uninstall();
    for (const ref of adapted) {
      const component = ref.deref();
      if (!component) continue;
      bestEffort(() => {
        const padding: unknown = Reflect.get(component, "outputPad");
        if (typeof padding === "number") component.setOutputPad(padding);
      });
    }
    adapted.clear();
  };
}
