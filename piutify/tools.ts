import {
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type AgentToolResult,
  type ExtensionAPI,
  type ToolDefinition,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type Component,
  Text,
  type TuiMouseEvent,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { patchToolUpdateDisplay, setToolShowImages, toolDisplayState } from "../host.ts";
import { collectShellReceipts, type ShellEditReceipt, type ShellReceiptProvider } from "../qol/shell-receipts.ts";
import { collectToolLabels, type ToolLabel, type ToolLabelProvider } from "../tool-labels.ts";
import { sanitizeTerminal, singleLine } from "../tui/text.ts";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;

const builtinNames = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const isShell = (name: string) => name === "bash" || name === "powershell";

class NativeShellCall extends Container {
  native?: Component;
}

function statusGlyph(theme: Theme, context: RenderContext): string {
  return context.isError ? theme.fg("error", "×")
    : context.isPartial ? theme.fg("dim", "·") : theme.fg("success", "✓");
}

function receiptHeader(receipt: ShellEditReceipt, theme: Theme, context: RenderContext): string {
  const parts: string[] = [];
  const path = singleLine(receipt.path ?? "");
  if (path) parts.push(theme.fg("dim", path));
  if (receipt.added !== undefined || receipt.removed !== undefined) {
    const counts = [
      receipt.added === undefined ? "" : theme.fg("success", `+${receipt.added}`),
      receipt.removed === undefined ? "" : theme.fg("error", `-${receipt.removed}`),
    ].filter(Boolean).join(" ");
    parts.push(`${theme.fg("dim", "≈")} ${counts}`);
  }
  parts.push(theme.fg("dim", `· via ${singleLine(receipt.tool)}`));
  return `${statusGlyph(theme, context)} ${theme.fg("accent", theme.bold(receipt.kind))} ${parts.join(" ")}`;
}

function labelHeader(label: ToolLabel, theme: Theme, context: RenderContext): string {
  const toolName = singleLine(label.name) || "Tool";
  const detail = singleLine(label.detail);
  return `${statusGlyph(theme, context)} ${theme.fg("accent", theme.bold(toolName))}${detail ? ` ${colorCounts(detail, theme)}` : ""}`;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function colorCounts(text: string, theme: Theme): string {
  return text.split(/(?<!\S)([+-]\d+)(?!\S)/).map((part) =>
    theme.fg(/^\+\d+$/.test(part) ? "success" : /^-\d+$/.test(part) ? "error" : "dim", part)).join("");
}

function subject(name: string, args: unknown): string {
  const path = field(args, "path") ?? field(args, "file_path");
  if (!builtinNames.has(name)) return singleLine(field(args, "command") ?? path ?? field(args, "query") ?? field(args, "pattern") ?? field(args, "action"));
  if (isShell(name)) return singleLine(field(args, "command")) || "…";
  if (name === "grep" || name === "find") {
    const query = singleLine(field(args, "pattern")) || "…";
    return singleLine(path) ? `${query} in ${singleLine(path)}` : query;
  }
  return singleLine(path) || (name === "ls" ? "." : "…");
}

function textOutput(result: Result): string {
  const content: unknown = result.content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    const text = field(block, "text");
    return field(block, "type") === "text" && typeof text === "string" ? [text] : [];
  }).join("\n");
}

function linesOf(text: string): string[] {
  return text ? text.replace(/\n$/, "").split("\n") : [];
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function readPreview(text: string, result: Result): { text: string; remaining: number } {
  // these footers describe the file, not source lines to number or highlight.
  const footer = /\n\n\[(?:(\d+) more lines in file\. Use offset=\d+ to continue\.|Showing lines \d+-(\d+) of (\d+)(?: \([^\n]*\))?\. Use offset=\d+ to continue\.)\]$/.exec(text);
  if (footer) {
    return {
      text: text.slice(0, footer.index),
      remaining: footer[1] ? Number(footer[1]) : Math.max(0, Number(footer[3]) - Number(footer[2])),
    };
  }
  const truncation = field(result.details, "truncation");
  return {
    text,
    remaining: field(truncation, "truncated") ? Math.max(0, count(field(truncation, "totalLines")) - count(field(truncation, "outputLines"))) : 0,
  };
}

// preserve inline image protocols and their reserved rows in expanded output.
function hasImageSequence(line: string): boolean {
  return /\x1b(?:_G|\]1337;File=|P[0-?]*[ -/]*q)/.test(line);
}

class Preview implements Component {
  private cachedWidth?: number;
  private cachedLines?: string[];
  private childBounds = { x: 0, y: 0, width: 0, height: 0 };
  child?: Component;
  downstream?: Component;

  constructor(
    public draw: (width: number) => readonly string[],
    public context: RenderContext,
    public theme: Theme,
    public header?: () => string,
  ) {}

  get focused(): boolean { return this.child && "focused" in this.child ? this.child.focused === true : false; }
  set focused(value: boolean) { if (this.child && "focused" in this.child) this.child.focused = value; }
  get wantsKeyRelease(): boolean { return this.child?.wantsKeyRelease ?? false; }
  get capturesViewportInput(): boolean { return this.child?.capturesViewportInput ?? false; }
  handleInput(data: string): void {
    try { this.child?.handleInput?.(data); } catch { /* a failing downstream tool renderer cannot crash input. */ }
  }

  handleMouse(event: TuiMouseEvent) {
    try {
      const bounds = this.childBounds;
      if (event.x < bounds.x || event.x >= bounds.x + bounds.width || event.y < bounds.y || event.y >= bounds.y + bounds.height) return undefined;
      return this.child?.handleMouse?.({ ...event, x: event.x - bounds.x, y: event.y - bounds.y, width: bounds.width, height: bounds.height });
    } catch { return undefined; }
  }

  render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (!width) return [];
    if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
    try {
      const padding = Number.isFinite(this.context.outputPad) ? Math.max(0, Math.floor(this.context.outputPad)) : 0;
      const pad = Math.min(padding, Math.floor((width - 1) / 2));
      const available = width - pad * 2;
      const indent = Math.min(4, available - 1);
      const bodyWidth = available - indent;
      const prefix = " ".repeat(pad) + this.theme.fg("dim", this.theme.fg("accent", "  │ ".slice(0, indent)));
      const lines = this.context.expanded ? this.draw(bodyWidth) : [];
      const header = this.header ? [" ".repeat(pad) + truncateToWidth(this.header(), available, "…")] : [];
      this.childBounds = { x: pad + indent, y: header.length + 1, width: bodyWidth, height: lines.length };
      this.cachedWidth = width;
      this.cachedLines = lines.length ? [...header, "", ...lines.map((line) => prefix + (hasImageSequence(line) ? line : truncateToWidth(line, bodyWidth, "…")))] : header;
      return this.cachedLines;
    } catch {
      this.cachedWidth = width;
      this.cachedLines = [];
      return this.cachedLines;
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    try { this.child?.invalidate(); } catch { /* invalidation is best effort. */ }
  }
}

function preview(context: RenderContext, theme: Theme, draw: Preview["draw"], header?: Preview["header"], render?: (last: Component | undefined) => Component | undefined): Preview {
  const component = context.lastComponent instanceof Preview ? context.lastComponent : new Preview(draw, context, theme, header);
  if (component.context.toolCallId !== context.toolCallId) component.downstream = undefined;
  let child: Component | undefined;
  try { if (render) child = component.downstream = render(component.downstream); }
  catch { component.downstream = undefined; }
  component.draw = child ? (width) => {
    try { return child.render(width); }
    catch {
      component.downstream = undefined;
      component.child = undefined;
      return draw(width);
    }
  } : draw;
  component.context = context;
  component.theme = theme;
  component.header = header;
  component.child = context.expanded ? child : undefined;
  component.invalidate();
  return component;
}

function provider<T>(read: () => T | undefined): T | undefined {
  try { return read(); } catch { return undefined; }
}

// pi appends native images outside renderer slots and has no collapse-aware image option.
export function installCollapsedToolImages(enabled: () => boolean): () => void {
  return patchToolUpdateDisplay((component, original) => {
    const { expanded, showImages } = toolDisplayState(component);
    let suppress: boolean;
    try { suppress = enabled() && !expanded; } catch { suppress = false; }
    if (suppress) setToolShowImages(component, false);
    try { original(); }
    finally { setToolShowImages(component, showImages); }
  });
}

export function registerToolReceipts(pi: ExtensionAPI, enabled: () => boolean): void {
  let labelFor: ToolLabelProvider = () => undefined;
  let receiptFor: ShellReceiptProvider = () => undefined;
  const editCounts = new WeakMap<RenderContext["state"], string>();
  pi.on("session_start", () => {
    try {
      labelFor = collectToolLabels(pi);
      receiptFor = collectShellReceipts(pi);
    } catch { /* keep the built-in labels when a contributor cannot be collected. */ }
  });
  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    if (!enabled()) {
      if (!isShell(name)) return downstream;
      return {
        ...downstream,
        renderCall(args: unknown, theme, context: RenderContext) {
          const component = context.lastComponent instanceof NativeShellCall ? context.lastComponent : new NativeShellCall();
          try { component.native = downstream?.renderCall?.(args, theme, { ...context, lastComponent: component.native }); }
          catch { component.native = undefined; }
          const receipt = context.argsComplete && !context.expanded ? provider(() => receiptFor(name, args)) : undefined;
          const label = !receipt && context.argsComplete && !context.expanded ? provider(() => labelFor(name, args)) : undefined;
          component.clear();
          if (receipt) component.addChild(new Text(receiptHeader(receipt, theme, context), 0, 0));
          else if (label) component.addChild(new Text(labelHeader(label, theme, context), 0, 0));
          else component.addChild(component.native ?? new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0));
          return component;
        },
      };
    }
    const builtin = builtinNames.has(name);
    return {
      renderShell: "self",
      renderCall(args: unknown, theme, context: RenderContext) {
        const receipt = context.argsComplete ? provider(() => receiptFor(name, args)) : undefined;
        const label = !receipt && context.argsComplete ? provider(() => labelFor(name, args)) : undefined;
        const header = () => {
          if (receipt) return receiptHeader(receipt, theme, context);
          const glyph = statusGlyph(theme, context);
          const toolName = singleLine(label?.name ?? name) || "Tool";
          const detail = label ? singleLine(label.detail) : subject(name, args);
          if (!label && isShell(name)) return `${glyph} ${theme.fg("accent", detail)}`;
          const counts = context.state && typeof context.state === "object" ? editCounts.get(context.state) : undefined;
          return `${glyph} ${theme.fg("accent", theme.bold(toolName))}${detail ? ` ${label ? colorCounts(detail, theme) : theme.fg("dim", detail)}` : ""}${counts ? ` ${colorCounts(counts, theme)}` : ""}`;
        };
        try {
          return preview(context, theme, () => [], header, !builtin || context.expanded
            ? (lastComponent) => downstream?.renderCall?.(args, theme, { ...context, lastComponent }) : undefined);
        } catch {
          return preview(context, theme, () => [], () => `${statusGlyph(theme, context)} ${theme.fg("accent", singleLine(name) || "Tool")}`);
        }
      },
      renderResult(result: Result, options, theme, context: RenderContext) {
        if (name === "edit" && context.state && typeof context.state === "object") {
          const diff: unknown = field(result.details, "diff");
          if (!context.isError && typeof diff === "string") {
            const added = diff.match(/^\+\s*\d+ /gm)?.length ?? 0;
            const removed = diff.match(/^-\s*\d+ /gm)?.length ?? 0;
            editCounts.set(context.state, `+${added} -${removed}`);
          } else editCounts.delete(context.state);
        }
        try { return preview(context, theme, (width) => {
          const args: unknown = context.args;
          const content: unknown = result.content;
          const hasImage = Array.isArray(content) && content.some((block: unknown) => field(block, "type") === "image");
          const isCode = !context.isError && !hasImage && (name === "read" || name === "write");
          const diffText = field(result.details, "diff");
          const diff = !context.isError && name === "edit" && typeof diffText === "string" ? linesOf(sanitizeTerminal(diffText)) : undefined;
          const written = field(args, "content");
          const raw = name === "write" && isCode && !options.isPartial && typeof written === "string" ? written : textOutput(result);
          const body = name === "read" && isCode ? readPreview(sanitizeTerminal(raw), result) : { text: sanitizeTerminal(raw), remaining: 0 };
          let lines = linesOf(body.text);
          if (!lines.length && context.isError) lines = ["tool failed"];
          if (!lines.length && hasImage) lines = ["Image"];
          const start = name === "read" ? count(field(args, "offset")) || 1 : 1;
          const digits = String(start + Math.max(0, lines.length - 1)).length;
          const path = singleLine(field(args, "path") ?? field(args, "file_path"));
          const rendered = diff !== undefined ? linesOf(renderDiff(diff.join("\n"), { filePath: path }))
            : isCode && lines.length ? highlightCode(lines.join("\n"), getLanguageFromPath(path)).map((line, index) =>
              `${theme.fg("dim", String(start + index).padStart(digits) + "  ")}${line}`)
            : lines.map((line) => theme.fg(context.isError ? "error" : "toolOutput", line));
          const unsupportedBy = name === "read" ? singleLine(field(result.details, "imageUnsupportedByModel")) : "";
          if (unsupportedBy) rendered.push(theme.fg("warning", `[${unsupportedBy} does not support images; it saw a placeholder instead]`));
          if (body.remaining > 0) rendered.push(theme.fg("dim", `…(${body.remaining} unread lines in file)`));
          return rendered.flatMap((line) => wrapTextWithAnsi(line, width));
        }, undefined, !builtin || options.expanded
          ? (lastComponent) => downstream?.renderResult?.(result, options, theme, { ...context, lastComponent }) : undefined);
        } catch {
          return preview(context, theme, () => [], () => `${statusGlyph(theme, context)} ${theme.fg("accent", singleLine(name) || "Tool")}`);
        }
      },
    };
  });
}
