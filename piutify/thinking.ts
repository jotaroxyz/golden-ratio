import type { AssistantMessageComponent, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, MouseRegion, Text, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { assistantRenderState, mouseRegionChild, patchAssistantUpdateContent, setMouseRegionChild } from "../host.ts";
import { sanitizeTerminal } from "../tui/text.ts";

type Message = Parameters<AssistantMessageComponent["updateContent"]>[0];

class ThinkingPanel implements Component {
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    private readonly text: string,
    private readonly padding: number,
    private readonly getTheme: () => Theme,
    private readonly collapsed = false,
    private readonly streaming = false,
  ) {}

  render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (!width) return [];
    if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
    try {
      const theme = this.getTheme();
      const panelWidth = Math.max(1, Math.floor(width * 0.65));
      const margin = Math.floor((width - panelWidth) / 2);
      const pad = Math.min(this.padding, Math.floor((panelWidth - 1) / 2));
      const contentWidth = Math.max(1, panelWidth - pad * 2);
      const rule = (length: number) => theme.fg("dim", "─".repeat(length));
      const ink = (text: string) => theme.fg("thinkingText", text);
      let lines: string[];
      if (this.collapsed) {
        const text = this.text.replace(/\n+/g, " ");
        const preview = this.streaming
          ? sliceByColumn(text, Math.max(0, visibleWidth(text) - contentWidth), contentWidth, true)
          : truncateToWidth(text, contentWidth, "…");
        const remaining = width - visibleWidth(preview);
        const left = Math.floor(remaining / 2);
        const right = remaining - left;
        lines = [
          (left ? rule(left - 1) + " " : "") + ink(preview) + (right ? " " + rule(right - 1) : ""),
        ];
      } else {
        const inset = " ".repeat(margin);
        const outset = " ".repeat(width - panelWidth - margin);
        const label = truncateToWidth("Thinking", panelWidth, "");
        const gap = Math.min(1, panelWidth - visibleWidth(label));
        const line = rule(Math.max(0, panelWidth - visibleWidth(label) - gap));
        lines = [
          inset + ink(label) + " ".repeat(gap) + line + outset,
          ...this.text.split("\n").flatMap((line) => line ? wrapTextWithAnsi(line, contentWidth) : [""]).map((line) => {
            const content = truncateToWidth(line, contentWidth, "");
            const left = Math.floor((panelWidth - visibleWidth(content)) / 2);
            return inset + " ".repeat(left) + ink(content) + " ".repeat(panelWidth - left - visibleWidth(content)) + outset;
          }),
          inset + line + " ".repeat(gap) + ink(label) + outset,
        ];
      }
      this.cachedWidth = width;
      this.cachedLines = lines;
      return this.cachedLines;
    } catch {
      this.cachedWidth = width;
      this.cachedLines = [];
      return this.cachedLines;
    }
  }

  invalidate(): void { this.cachedWidth = undefined; this.cachedLines = undefined; }
}

function thinkingRuns(message: Message): string[] {
  const runs: string[] = [];
  let run = "";
  const flush = () => {
    if (run) {
      runs.push(sanitizeTerminal(run, 4));
      run = "";
    }
  };
  for (const block of message.content) {
    if (block.type === "thinking") {
      const text = block.thinking.trim();
      if (text) run += (run ? "\n\n" : "") + text;
    } else flush();
  }
  flush();
  return runs;
}

// pi exposes no thinking renderer; adapt only its native thinking regions, retaining their click handlers.
export function installThinkingPanels(getTheme: () => Theme): () => void {
  return patchAssistantUpdateContent((component, message, isStreaming, original) => {
    original();
    try {
      const container = component.children[0];
      if (!(container instanceof Container)) return;
      const runs = thinkingRuns(message);
      let index = 0;
      const { padding } = assistantRenderState(component);
      for (const region of container.children) {
        if (!(region instanceof MouseRegion)) continue;
        const text = runs[index++];
        if (text === undefined) continue;
        const child = mouseRegionChild(region);
        if (child instanceof Markdown || child instanceof Text) {
          setMouseRegionChild(region, new ThinkingPanel(text, padding, getTheme, child instanceof Text, isStreaming === true));
        }
      }
    } catch { /* retain the native assistant output if adaptation fails. */ }
  });
}
