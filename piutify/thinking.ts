import type { AssistantMessageComponent, Theme } from "@earendil-works/pi-coding-agent";
import {Container, Markdown, MouseRegion, Text, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component} from "@earendil-works/pi-tui";
import {assistantRenderState, mouseRegionChild, patchAssistantUpdateContent, setMouseRegionChild} from "../host.ts";
import {sanitizeTerminal} from "../tui/text.ts";
import {attempt, bestEffort, columns} from "./support.ts";

type Message = Parameters<AssistantMessageComponent["updateContent"]>[0];

const rule = (theme: Theme, length: number) => theme.fg("dim", "─".repeat(length));
const ink = (theme: Theme, text: string) => theme.fg("thinkingText", text);

class ThinkingPanel implements Component {
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly text: string,
    private readonly padding: number,
    private readonly getTheme: () => Theme,
    private readonly collapsed = false,
    private readonly streaming = false,
  ) {}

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

  private collapsedLines(width: number, contentWidth: number, theme: Theme): string[] {
    const text = this.text.replace(/\n+/g, " ");
    const preview = this.streaming ? sliceByColumn(text, Math.max(0, visibleWidth(text) - contentWidth), contentWidth, true) : truncateToWidth(text, contentWidth, "…");
    const left = Math.floor((width - visibleWidth(preview)) / 2);
    const right = width - visibleWidth(preview) - left;
    return [(left ? rule(theme, left - 1) + " " : "") + ink(theme, preview) + (right ? " " + rule(theme, right - 1) : "")];
  }

  private expandedLines(width: number, panelWidth: number, margin: number, contentWidth: number, theme: Theme): string[] {
    const inset = " ".repeat(margin);
    const outset = " ".repeat(width - panelWidth - margin);
    const label = truncateToWidth("Thinking", panelWidth, "");
    const gap = Math.min(1, panelWidth - visibleWidth(label));
    const line = rule(theme, Math.max(0, panelWidth - visibleWidth(label) - gap));
    const content = this.text.split("\n").flatMap((text) => text ? wrapTextWithAnsi(text, contentWidth) : [""]).map((text) => {
      const fitted = truncateToWidth(text, contentWidth, "");
      const left = Math.floor((panelWidth - visibleWidth(fitted)) / 2);
      return inset + " ".repeat(left) + ink(theme, fitted) + " ".repeat(panelWidth - left - visibleWidth(fitted)) + outset;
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
      runs.push(sanitizeTerminal(parts.join("\n\n"), 4));
      parts = [];
    }
  }
  return parts.length ? [...runs, sanitizeTerminal(parts.join("\n\n"), 4)] : runs;
}

// pi exposes no thinking renderer; adapt only its native thinking regions, retaining their click handlers.
export function installThinkingPanels(getTheme: () => Theme): () => void {
  return patchAssistantUpdateContent((component, message, isStreaming, original) => {
    const callOriginal = typeof isStreaming === "function" ? isStreaming : original;
    const streaming = typeof isStreaming === "function" ? false : isStreaming;
    callOriginal();
    // retain the native assistant output if adaptation fails.
    bestEffort(() => {
      const container = component.children[0];
      if (!(container instanceof Container)) return;
      const runs = thinkingRuns(message);
      const { padding } = assistantRenderState(component);
      for (const [index, region] of container.children.filter((child): child is MouseRegion => child instanceof MouseRegion).entries()) {
        const text = runs[index];
        if (text === undefined) break;
        const child = mouseRegionChild(region);
        if (child instanceof Markdown || child instanceof Text) {
          setMouseRegionChild(region, new ThinkingPanel(text, padding, getTheme, child instanceof Text, streaming === true));
        }
      }
    });
  });
}
