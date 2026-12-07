import {
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  ToolExecutionComponent,
  type AgentToolResult,
  type ExtensionAPI,
  type ToolDefinition,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type TuiMouseEvent,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { collectToolLabels, type ToolLabelProvider } from "../tool-labels.ts";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;

const builtinNames = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
}

function sanitize(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/g, "\n")
    // normalize c1 sequences before removing complete or streaming terminal controls.
    .replace(/[\u0080-\u009f]/g, (char) => `\x1b${String.fromCharCode(char.charCodeAt(0) - 0x40)}`)
    .replace(/\x1b[\]P^_X][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, "")
    .replace(/\x1b[ -/]*[@-~]?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/\t/g, "   ");
}

function singleLine(value: unknown): string {
  return sanitize(value).replace(/\s+/g, " ").trim();
}

function colorCounts(text: string, theme: Theme): string {
  return text.split(/(?<!\S)([+-]\d+)(?!\S)/).map((part) =>
    theme.fg(/^\+\d+$/.test(part) ? "success" : /^-\d+$/.test(part) ? "error" : "dim", part)).join("");
}

function subject(name: string, args: unknown): string {
  const path = field(args, "path") ?? field(args, "file_path");
  if (!builtinNames.has(name)) return singleLine(field(args, "command") ?? path ?? field(args, "query") ?? field(args, "pattern") ?? field(args, "action"));
  if (name === "bash" || name === "powershell") return singleLine(field(args, "command")) || "…";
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
  handleInput(data: string): void { this.child?.handleInput?.(data); }

  handleMouse(event: TuiMouseEvent) {
    const bounds = this.childBounds;
    if (event.x < bounds.x || event.x >= bounds.x + bounds.width || event.y < bounds.y || event.y >= bounds.y + bounds.height) return undefined;
    return this.child?.handleMouse?.({ ...event, x: event.x - bounds.x, y: event.y - bounds.y, width: bounds.width, height: bounds.height });
  }

  render(width: number): string[] {
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (!width) return [];
    if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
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
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.child?.invalidate();
  }
}

function preview(context: RenderContext, theme: Theme, draw: Preview["draw"], header?: Preview["header"], render?: (last: Component | undefined) => Component | undefined): Preview {
  const component = context.lastComponent instanceof Preview ? context.lastComponent : new Preview(draw, context, theme, header);
  if (component.context.toolCallId !== context.toolCallId) component.downstream = undefined;
  let child: Component | undefined;
  try { if (render) child = component.downstream = render(component.downstream); }
  catch { component.downstream = undefined; }
  component.draw = child ? (width) => child.render(width) : draw;
  component.context = context;
  component.theme = theme;
  component.header = header;
  component.child = context.expanded ? child : undefined;
  component.invalidate();
  return component;
}

// pi appends native images outside renderer slots and has no collapse-aware image option.
export function installCollapsedToolImages(enabled: () => boolean): () => void {
  const prototype = ToolExecutionComponent.prototype as unknown as {
    updateDisplay(): void;
    expanded: boolean;
    showImages: boolean;
  };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- retained for .call() and identity-based restoration.
  const original = prototype.updateDisplay;
  const replacement: typeof original = function (this: typeof prototype) {
    const showImages = this.showImages;
    if (enabled() && !this.expanded) this.showImages = false;
    try { original.call(this); }
    finally { this.showImages = showImages; }
  };
  prototype.updateDisplay = replacement;
  return () => { if (prototype.updateDisplay === replacement) prototype.updateDisplay = original; };
}

export function registerToolReceipts(pi: ExtensionAPI, enabled: () => boolean): void {
  let labelFor: ToolLabelProvider = () => undefined;
  const editCounts = new WeakMap<RenderContext["state"], string>();
  pi.on("session_start", () => { labelFor = collectToolLabels(pi); });
  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    if (!enabled()) return downstream;
    const builtin = builtinNames.has(name);
    return {
      renderShell: "self",
      renderCall(args: unknown, theme, context: RenderContext) {
        const label = context.argsComplete ? labelFor(name, args) : undefined;
        const header = () => {
          const glyph = context.isError ? theme.fg("error", "×")
            : context.isPartial ? theme.fg("dim", "·") : theme.fg("success", "✓");
          const toolName = singleLine(label?.name ?? name) || "Tool";
          const detail = label ? singleLine(label.detail) : subject(name, args);
          if (!label && (name === "bash" || name === "powershell")) return `${glyph} ${theme.fg("accent", detail)}`;
          const counts = editCounts.get(context.state);
          return `${glyph} ${theme.fg("accent", theme.bold(toolName))}${detail ? ` ${label ? colorCounts(detail, theme) : theme.fg("dim", detail)}` : ""}${counts ? ` ${colorCounts(counts, theme)}` : ""}`;
        };
        return preview(context, theme, () => [], header, !builtin || context.expanded
          ? (lastComponent) => downstream?.renderCall?.(args, theme, { ...context, lastComponent }) : undefined);
      },
      renderResult(result: Result, options, theme, context: RenderContext) {
        if (name === "edit") {
          const diff: unknown = field(result.details, "diff");
          if (!context.isError && typeof diff === "string") {
            const added = diff.match(/^\+\s*\d+ /gm)?.length ?? 0;
            const removed = diff.match(/^-\s*\d+ /gm)?.length ?? 0;
            editCounts.set(context.state, `+${added} -${removed}`);
          } else editCounts.delete(context.state);
        }
        return preview(context, theme, (width) => {
          const args: unknown = context.args;
          const content: unknown = result.content;
          const hasImage = Array.isArray(content) && content.some((block: unknown) => field(block, "type") === "image");
          const isCode = !context.isError && !hasImage && (name === "read" || name === "write");
          const diffText = field(result.details, "diff");
          const diff = !context.isError && name === "edit" && typeof diffText === "string" ? linesOf(sanitize(diffText)) : undefined;
          const written = field(args, "content");
          const raw = name === "write" && isCode && !options.isPartial && typeof written === "string" ? written : textOutput(result);
          const body = name === "read" && isCode ? readPreview(sanitize(raw), result) : { text: sanitize(raw), remaining: 0 };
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
      },
    };
  });
}
