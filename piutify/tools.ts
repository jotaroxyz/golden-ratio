import {
  createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
  createPowerShellToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  getLanguageFromPath, highlightCode, renderDiff, type AgentToolResult, type ExtensionAPI, type ToolDefinition, type ToolRenderers, type Theme,
} from "@earendil-works/pi-coding-agent";
import {Container, type Component, Text, type TuiMouseEvent, truncateToWidth, wrapTextWithAnsi} from "@earendil-works/pi-tui";
import {patchToolUpdateDisplay, setToolShowImages, toolDisplayState} from "../host.ts";
import {collectShellReceipts, type ShellEditReceipt, type ShellReceiptProvider} from "../qol/shell-receipts.ts";
import {collectToolLabels, type ToolLabel, type ToolLabelProvider} from "../tool-labels.ts";
import {sanitizeTerminal, singleLine} from "../tui/text.ts";
import {attempt, bestEffort, columns, rescue} from "./support.ts";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;

const builtinNames = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const nativeCallSources = new Map<string, string>();
const nativeCallSource = (name: string): string => {
  let source = nativeCallSources.get(name);
  if (source === undefined) {
    const definition = name === "read" ? createReadToolDefinition("")
      : name === "bash" ? createBashToolDefinition("")
        : name === "powershell" ? createPowerShellToolDefinition("")
          : name === "edit" ? createEditToolDefinition("")
            : name === "write" ? createWriteToolDefinition("")
              : name === "grep" ? createGrepToolDefinition("")
                : name === "find" ? createFindToolDefinition("")
                  : name === "ls" ? createLsToolDefinition("") : undefined;
    source = definition?.renderCall?.toString() ?? "";
    nativeCallSources.set(name, source);
  }
  return source;
};
const usesNativeBuiltinRenderer = (name: string, downstream: ToolRenderers | undefined): boolean => {
  if (!builtinNames.has(name) || typeof downstream?.renderCall !== "function") return false;
  return nativeCallSource(name) === downstream.renderCall.toString();
};
const isShell = (name: string): boolean => name === "bash" || name === "powershell";
const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
const statusGlyph = (theme: Theme, context: RenderContext): string =>
  context.isError ? theme.fg("error", "×") : context.isPartial ? theme.fg("dim", "·") : theme.fg("success", "✓");
const colorCounts = (text: string, theme: Theme): string =>
  text.split(/(?<!\S)([+-]\d+)(?!\S)/).map((part) => theme.fg(/^\+\d+$/.test(part) ? "success" : /^-\d+$/.test(part) ? "error" : "dim", part)).join("");
const toolTitle = (theme: Theme, text: string): string => theme.fg("accent", theme.bold(text));
const toolLine = (theme: Theme, context: RenderContext, title: string, detail = ""): string =>
  `${statusGlyph(theme, context)} ${title}${detail ? ` ${detail}` : ""}`;
const fallbackHeader = (name: string, theme: Theme, context: RenderContext): string =>
  toolLine(theme, context, toolTitle(theme, singleLine(name) || "Tool"));

class NativeShellCall extends Container { native?: Component }

const receiptHeader = (receipt: ShellEditReceipt, theme: Theme, context: RenderContext): string => {
  const path = singleLine(receipt.path ?? "");
  const counts = receipt.added === undefined && receipt.removed === undefined ? ""
    : `${theme.fg("dim", "≈")} ${[
      receipt.added === undefined ? "" : theme.fg("success", `+${receipt.added}`),
      receipt.removed === undefined ? "" : theme.fg("error", `-${receipt.removed}`),
    ].filter(Boolean).join(" ")}`;
  return toolLine(theme, context, toolTitle(theme, receipt.kind), [
    path ? theme.fg("dim", path) : "",
    counts,
    theme.fg("dim", `· via ${singleLine(receipt.tool)}`),
  ].filter(Boolean).join(" "));
};

const labelHeader = (label: ToolLabel, theme: Theme, context: RenderContext): string => {
  const detail = singleLine(label.detail);
  return toolLine(theme, context, toolTitle(theme, singleLine(label.name) || "Tool"), detail ? colorCounts(detail, theme) : "");
};

const subject = (name: string, args: unknown): string => {
  const path = field(args, "path") ?? field(args, "file_path");
  if (!builtinNames.has(name)) return singleLine(field(args, "command") ?? path ?? field(args, "query") ?? field(args, "pattern") ?? field(args, "action"));
  if (isShell(name)) return singleLine(field(args, "command")) || "…";
  const query = singleLine(field(args, "pattern")) || "…";
  return name === "grep" || name === "find" ? query + (singleLine(path) ? ` in ${singleLine(path)}` : "") : singleLine(path) || (name === "ls" ? "." : "…");
};

const textOutput = (result: Result): string => Array.isArray(result.content)
  ? result.content.flatMap((block: unknown) =>
    field(block, "type") === "text" && typeof field(block, "text") === "string" ? [field(block, "text")] : []).join("\n")
  : "";

const linesOf = (text: string): string[] => text ? text.replace(/\n$/, "").split("\n") : [];
const count = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

const readPreview = (text: string, result: Result): [body: string, remaining: number] => {
  // these footers describe the file, not source lines to number or highlight.
  const footer = /\n\n\[(?:(\d+) more lines in file\. Use offset=\d+ to continue\.|Showing lines \d+-(\d+) of (\d+)(?: \([^\n]*\))?\. Use offset=\d+ to continue\.)\]$/.exec(text);
  if (footer) return [text.slice(0, footer.index), footer[1] ? Number(footer[1]) : Math.max(0, Number(footer[3]) - Number(footer[2]))];
  const truncation = field(result.details, "truncation");
  return [text, field(truncation, "truncated") ? Math.max(0, count(field(truncation, "totalLines")) - count(field(truncation, "outputLines"))) : 0];
};

// preserve inline image protocols and their reserved rows in expanded output.
const hasImageSequence = (line: string): boolean => /\x1b(?:_G|\]1337;File=|P[0-?]*[ -/]*q)/.test(line);

class Preview implements Component {
  private cache?: { width: number; lines: string[] };
  private bounds = { x: 0, y: 0, width: 0, height: 0 };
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
  readonly handleInput = (data: string): void => bestEffort(() => this.child?.handleInput?.(data)); // a failing downstream tool renderer cannot crash input.

  readonly handleMouse = (event: TuiMouseEvent) => attempt(() => {
    const { x, y, width, height } = this.bounds;
    return event.x < x || event.x >= x + width || event.y < y || event.y >= y + height ? undefined
      : this.child?.handleMouse?.({ ...event, x: event.x - x, y: event.y - y, width, height });
  }, undefined);

  readonly render = (width: number): string[] => this.renderWidth(columns(width));
  private readonly renderWidth = (width: number): string[] => width ? this.cache?.width === width ? this.cache.lines : this.renderLines(width) : [];

  private readonly renderLines = (width: number): string[] => rescue(() => {
    const padding = Number.isFinite(this.context.outputPad) ? Math.max(0, Math.floor(this.context.outputPad)) : 0;
    const pad = Math.min(padding, Math.floor((width - 1) / 2));
    const available = width - pad * 2;
    const indent = Math.min(4, available - 1);
    const bodyWidth = available - indent;
    const prefix = " ".repeat(pad) + this.theme.fg("dim", this.theme.fg("accent", "  │ ".slice(0, indent)));
    const lines = this.context.expanded ? this.draw(bodyWidth) : [];
    const header = this.header ? [" ".repeat(pad) + truncateToWidth(this.header(), available, "…")] : [];
    this.bounds = { x: pad + indent, y: header.length + 1, width: bodyWidth, height: lines.length };
    this.cache = {
      width,
      lines: lines.length ? [...header, "", ...lines.map((line) =>
        prefix + (hasImageSequence(line) ? line : truncateToWidth(line, bodyWidth, "…")))] : header,
    };
    return this.cache.lines;
  }, () => (this.cache = { width, lines: [] }).lines);

  readonly invalidate = (): void => {
    this.cache = undefined;
    bestEffort(() => this.child?.invalidate()); // invalidation is best effort.
  };
}

function preview(
  context: RenderContext,
  theme: Theme,
  draw: Preview["draw"],
  header?: Preview["header"],
  render?: (last: Component | undefined) => Component | undefined,
): Preview {
  const component = context.lastComponent instanceof Preview ? context.lastComponent : new Preview(draw, context, theme, header);
  component.downstream = component.context.toolCallId === context.toolCallId ? component.downstream : undefined;
  const child = render ? attempt(() => render(component.downstream), undefined) : undefined;
  component.downstream = render ? child : component.downstream;
  component.draw = child ? (width) => rescue(() => child.render(width), () => {
    component.downstream = component.child = undefined;
    return draw(width);
  }) : draw;
  Object.assign(component, { context, theme, header, child: context.expanded ? child : undefined });
  component.invalidate();
  return component;
}

const errorPreview = (context: RenderContext, theme: Theme, name: string): Preview => preview(context, theme, () => [], () => fallbackHeader(name, theme, context));

// pi appends native images outside renderer slots and has no collapse-aware image option.
export function installCollapsedToolImages(enabled: () => boolean): () => void {
  return patchToolUpdateDisplay((component, original) => {
    const { expanded, showImages } = toolDisplayState(component);
    if (attempt(() => enabled() && !expanded, false)) setToolShowImages(component, false);
    try {
      original();
    } finally {
      setToolShowImages(component, showImages);
    }
  });
}

export function registerToolReceipts(pi: ExtensionAPI, enabled: () => boolean): void {
  const providers: { labelFor: ToolLabelProvider; receiptFor: ShellReceiptProvider } = {
    labelFor: () => undefined,
    receiptFor: () => undefined,
  };
  const editCounts = new WeakMap<RenderContext["state"], string>();
  pi.on("session_start", () => bestEffort(() => Object.assign(providers, {
    labelFor: collectToolLabels(pi),
    receiptFor: collectShellReceipts(pi),
  }))); // keep the built-in labels when a contributor cannot be collected.
  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    const resolve = (args: unknown, allowed: boolean): [ShellEditReceipt | undefined, ToolLabel | undefined] => {
      const receipt = allowed ? attempt(() => providers.receiptFor(name, args), undefined) : undefined;
      return [receipt, receipt || !allowed ? undefined : attempt(() => providers.labelFor(name, args), undefined)];
    };
    if (!enabled()) {
      if (!isShell(name)) return downstream;
      return {
        ...downstream,
        renderCall(args: unknown, theme, context: RenderContext) {
          const component = context.lastComponent instanceof NativeShellCall ? context.lastComponent : new NativeShellCall();
          component.native = attempt(() => downstream?.renderCall?.(args, theme, { ...context, lastComponent: component.native }), undefined);
          const [receipt, label] = resolve(args, context.argsComplete && !context.expanded);
          component.clear();
          component.addChild(receipt
            ? new Text(receiptHeader(receipt, theme, context), 0, 0)
            : label ? new Text(labelHeader(label, theme, context), 0, 0)
              : component.native ?? new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0));
          return component;
        },
      };
    }
    const builtin = builtinNames.has(name);
    const native = usesNativeBuiltinRenderer(name, downstream) && !isShell(name);
    const editCount = (context: RenderContext): string | undefined =>
      context.state && typeof context.state === "object" ? editCounts.get(context.state) : undefined;
    return {
      renderShell: "self",
      renderCall(args: unknown, theme, context: RenderContext) {
        const [receipt, label] = resolve(args, context.argsComplete);
        const header = (): string => {
          if (receipt) return receiptHeader(receipt, theme, context);
          const counts = editCount(context);
          const glyph = statusGlyph(theme, context);
          const detail = subject(name, args);
          return label ? `${labelHeader(label, theme, context)}${counts ? ` ${colorCounts(counts, theme)}` : ""}`
            : isShell(name) ? `${glyph} ${theme.fg("accent", detail)}`
              : `${glyph} ${toolTitle(theme, singleLine(name) || "Tool")}${detail ? ` ${theme.fg("dim", detail)}` : ""}${counts ? ` ${colorCounts(counts, theme)}` : ""}`;
        };
        return rescue(() => preview(context, theme, () => [], header, !native && (!builtin || context.expanded)
          ? (lastComponent: Component | undefined) => downstream?.renderCall?.(args, theme, { ...context, lastComponent })
          : undefined), () => errorPreview(context, theme, name));
      },
      renderResult(result: Result, options, theme, context: RenderContext) {
        if (name === "edit" && context.state && typeof context.state === "object") {
          const diff: unknown = field(result.details, "diff");
          const counts = !context.isError && typeof diff === "string" ? `+${diff.match(/^\+\s*\d+ /gm)?.length ?? 0} -${diff.match(/^-\s*\d+ /gm)?.length ?? 0}` : undefined;
          if (counts) editCounts.set(context.state, counts);
          else editCounts.delete(context.state);
        }
        return rescue(() => preview(context, theme, (width) => {
          const args: unknown = context.args;
          const hasImage = Array.isArray(result.content) && result.content.some((block: unknown) => field(block, "type") === "image");
          const isCode = !context.isError && !hasImage && (name === "read" || name === "write");
          const diff = !context.isError && name === "edit" && typeof field(result.details, "diff") === "string"
            ? linesOf(sanitizeTerminal(field(result.details, "diff")))
            : undefined;
          const raw = name === "write" && isCode && !options.isPartial && typeof field(args, "content") === "string" ? field(args, "content") as string : textOutput(result);
          const [bodyText, remaining] = name === "read" && isCode ? readPreview(sanitizeTerminal(raw), result) : [sanitizeTerminal(raw), 0];
          const displayLines = linesOf(bodyText).length ? linesOf(bodyText) : context.isError ? ["tool failed"] : hasImage ? ["Image"] : [];
          const start = name === "read" ? count(field(args, "offset")) || 1 : 1;
          const digits = String(start + Math.max(0, displayLines.length - 1)).length;
          const rendered = diff !== undefined ? linesOf(renderDiff(diff.join("\n"), {
            filePath: singleLine(field(args, "path") ?? field(args, "file_path")),
          }))
            : isCode && displayLines.length ? highlightCode(displayLines.join("\n"),
              getLanguageFromPath(singleLine(field(args, "path") ?? field(args, "file_path")))).map((line, index) =>
              `${theme.fg("dim", String(start + index).padStart(digits) + "  ")}${line}`)
            : displayLines.map((line) => theme.fg(context.isError ? "error" : "toolOutput", line));
          const unsupportedBy = name === "read" ? singleLine(field(result.details, "imageUnsupportedByModel")) : "";
          return [...rendered,
            ...(unsupportedBy ? [theme.fg("warning", `[${unsupportedBy} does not support images; it saw a placeholder instead]`)] : []),
            ...(remaining > 0 ? [theme.fg("dim", `…(${remaining} unread lines in file)`)] : [])].flatMap((line) => wrapTextWithAnsi(line, width));
        }, undefined, !native && (!builtin || options.expanded)
          ? (lastComponent: Component | undefined) => downstream?.renderResult?.(result, options, theme, { ...context, lastComponent })
          : undefined), () => errorPreview(context, theme, name));
      },
    };
  });
}
