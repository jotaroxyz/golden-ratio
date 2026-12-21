import type { AssistantMessageComponent, Theme } from "@earendil-works/pi-coding-agent";
import {Container, Markdown, MouseRegion, Text, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component} from "@earendil-works/pi-tui";
import {assistantRenderState, mouseRegionChild, patchAssistantUpdateContent, setMouseRegionChild} from "../host.ts";
import {sanitizeTerminal} from "../tui/text.ts";
import {attempt, bestEffort, columns} from "./support.ts";

type Message = Parameters<AssistantMessageComponent["updateContent"]>[0];

const rule = (theme: Theme, length: number) => theme.fg("dim", "─".repeat(length));
const ink = (theme: Theme, text: string) => theme.fg("thinkingText", text);

const prefixSlice = (text: string, end: number): string => {
  if (end >= text.length) return text;
  let cut = end;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return text.slice(0, cut);
};

const tailSlice = (text: string, length: number): string => {
  if (length >= text.length) return text;
  let start = text.length - length;
  const code = text.charCodeAt(start);
  if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start--;
  return text.slice(start);
};

class ThinkingPanel implements Component {
  private cache?: { width: number; lines: string[] };
  private sanitized?: string;

  constructor(
    private readonly text: string,
    private readonly padding: number,
    private readonly getTheme: () => Theme,
    private readonly collapsed = false,
    private readonly streaming = false,
  ) {}

  matches(text: string, padding: number, getTheme: () => Theme, collapsed: boolean, streaming: boolean): boolean {
    return this.text === text && this.padding === padding && this.getTheme === getTheme
      && this.collapsed === collapsed && this.streaming === streaming;
  }

  get isCollapsed(): boolean { return this.collapsed; }

  render(width: number): string[] {
    width = columns(width);
    if (!width) return [];
    if (this.cache?.width === width) return this.cache.lines;
    return (this.cache = { width, lines: attempt(() => {
      const theme = this.getTheme();
      const panelWidth = Math.max(1, Math.floor(width * 0.65));
      const margin = Math.floor((width - panelWidth) / 2);
      const pad = Math.min(this.padding, Math.floor((panelWidth - 1) / 2));
      const contentWidth = Math.max(1, panelWidth - pad * 2);
      return this.collapsed ? this.collapsedLines(width, contentWidth, theme) : this.expandedLines(width, panelWidth, margin, contentWidth, theme);
    }, []) }).lines;
  }

  invalidate(): void { this.cache = undefined; }

  private sanitizedText(): string {
    return this.sanitized ??= sanitizeTerminal(this.text, 4);
  }

  private collapsedLines(width: number, contentWidth: number, theme: Theme): string[] {
    const budget = Math.max(160, contentWidth * 8 + 64);
    const raw = this.streaming ? tailSlice(this.text, budget) : prefixSlice(this.text, budget);
    const text = sanitizeTerminal(raw, 4).replace(/\n+/g, " ");
    const preview = this.streaming ? sliceByColumn(text, Math.max(0, visibleWidth(text) - contentWidth), contentWidth, true) : truncateToWidth(text, contentWidth, "…");
    const previewWidth = visibleWidth(preview);
    const left = Math.floor((width - previewWidth) / 2);
    const right = width - previewWidth - left;
    return [(left ? rule(theme, left - 1) + " " : "") + ink(theme, preview) + (right ? " " + rule(theme, right - 1) : "")];
  }

  private expandedLines(width: number, panelWidth: number, margin: number, contentWidth: number, theme: Theme): string[] {
    const inset = " ".repeat(margin);
    const outset = " ".repeat(width - panelWidth - margin);
    const label = truncateToWidth("Thinking", panelWidth, "");
    const gap = Math.min(1, panelWidth - visibleWidth(label));
    const line = rule(theme, Math.max(0, panelWidth - visibleWidth(label) - gap));
    const content = this.sanitizedText().split("\n").flatMap((text) => text ? wrapTextWithAnsi(text, contentWidth) : [""]).map((text) => {
      const width = visibleWidth(text);
      const fitted = width > contentWidth ? truncateToWidth(text, contentWidth, "") : text;
      const fittedWidth = width > contentWidth ? visibleWidth(fitted) : width;
      const left = Math.floor((panelWidth - fittedWidth) / 2);
      return inset + " ".repeat(left) + ink(theme, fitted) + " ".repeat(Math.max(0, panelWidth - left - fittedWidth)) + outset;
    });
    return [inset + ink(theme, label) + " ".repeat(gap) + line + outset, ...content, inset + line + " ".repeat(gap) + ink(theme, label) + outset];
  }
}

function thinkingRuns(message: Message): string[] {
  const runs: string[] = [];
  let parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "thinking") {
      const text = block.thinking.trim();
      if (text) parts.push(text);
    } else if (parts.length) {
      runs.push(parts.join("\n\n"));
      parts = [];
    }
  }
  if (parts.length) runs.push(parts.join("\n\n"));
  return runs;
}

// pi exposes no thinking renderer; adapt only its native thinking regions, retaining their click handlers.
export function installThinkingPanels(getTheme: () => Theme): () => void {
  const panels = new WeakMap<AssistantMessageComponent, (ThinkingPanel | undefined)[]>();
  return patchAssistantUpdateContent((component, message, isStreaming, original) => {
    const callOriginal = typeof isStreaming === "function" ? isStreaming : original;
    callOriginal();
    // retain the native assistant output if adaptation fails.
    bestEffort(() => {
      const container = component.children[0];
      if (!(container instanceof Container)) return;
      const runs = thinkingRuns(message);
      const { padding, streaming } = assistantRenderState(component);
      const previous = panels.get(component) ?? [];
      const next: (ThinkingPanel | undefined)[] = [];
      let index = 0;
      for (const region of container.children) {
        if (!(region instanceof MouseRegion)) continue;
        const text = runs[index];
        if (text === undefined) break;
        const child = mouseRegionChild(region);
        const collapsed = child instanceof Text || (child instanceof ThinkingPanel && child.isCollapsed);
        if (child instanceof Markdown || child instanceof Text || child instanceof ThinkingPanel) {
          const prior = previous[index];
          const panel = prior?.matches(text, padding, getTheme, collapsed, streaming)
            ? prior
            : new ThinkingPanel(text, padding, getTheme, collapsed, streaming);
          if (panel !== child) setMouseRegionChild(region, panel);
          next[index] = panel;
        }
        index++;
      }
      panels.set(component, next);
    });
  });
}
