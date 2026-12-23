import {
  createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
  createPowerShellToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  getLanguageFromPath, highlightCode, renderDiff, type AgentToolResult, type ExtensionAPI, type ToolDefinition, type ToolRenderers, type Theme,
} from "@earendil-works/pi-coding-agent";
import {Container, type Component, Text, type TuiMouseEvent, truncateToWidth, wrapTextWithAnsi} from "@earendil-works/pi-tui";
import {patchToolUpdateDisplay, setToolShowImages, toolDisplayState} from "../host.ts";
import {normalizeShellArguments} from "../qol/shell-args.ts";
import {collectShellReceipts, type ShellEditReceipt, type ShellReceiptProvider} from "../qol/shell-receipts.ts";
import {collectToolLabels, type ToolLabel, type ToolLabelProvider} from "../tool-labels.ts";
import {sanitizeTerminal, singleLine} from "../tui/text.ts";
import {isRecord} from "../util.ts";
import {attempt, bestEffort, columns, rescue} from "./support.ts";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;
type PreviewVersion = () => readonly unknown[];
interface PreviewBodyCache { key: readonly unknown[]; lines: string[] }
interface PreviewDrawState { body?: PreviewBodyCache }
const sameKey = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.length === right.length && left.every((value, index) => Object.is(value, right[index]));

const builtinNames = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
type RendererSlot = "renderCall" | "renderResult";
const nativeSources = new Map<string, Partial<Record<RendererSlot, string>>>();
const nativeSource = (name: string, slot: RendererSlot): string => {
  let sources = nativeSources.get(name);
  if (!sources) {
    const definition = name === "read" ? createReadToolDefinition("")
      : name === "bash" ? createBashToolDefinition("")
        : name === "powershell" ? createPowerShellToolDefinition("")
          : name === "edit" ? createEditToolDefinition("")
            : name === "write" ? createWriteToolDefinition("")
              : name === "grep" ? createGrepToolDefinition("")
                : name === "find" ? createFindToolDefinition("")
                  : name === "ls" ? createLsToolDefinition("") : undefined;
    sources = {
      renderCall: definition?.renderCall?.toString() ?? "",
      renderResult: definition?.renderResult?.toString() ?? "",
    };
    nativeSources.set(name, sources);
  }
  return sources[slot] ?? "";
};
const isShell = (name: string): boolean => name === "bash" || name === "powershell";
const usesNativeBuiltinRenderer = (name: string, slot: RendererSlot, downstream: ToolRenderers | undefined): boolean => {
  if (!builtinNames.has(name) || isShell(name)) return false;
  const renderer = downstream?.[slot];
  return typeof renderer === "function" && nativeSource(name, slot) === renderer.toString();
};
const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
const sameFields = (left: Record<string, unknown>, right: Record<string, unknown>): boolean => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && Object.is(left[key], right[key]));
};
// Shell aliases are normalized only at execution time; every display and receipt consumer needs the same canonical view.
const shellArgumentView = (name: string, args: unknown): unknown => {
  if (!isShell(name) || !isRecord(args)) return args;
  let view: Record<string, unknown>;
  try {
    const normalized = normalizeShellArguments(args, name);
    if (!isRecord(normalized)) return args;
    view = { ...normalized };
    if (!Object.keys(args).some((key) => /^time(?:out|ount)/i.test(key))) delete view.timeout;
  } catch {
    const command = field(args, "command") ?? field(args, "cmd") ?? field(args, "script");
    if (command === undefined) return args;
    view = { ...args, command };
    delete view.cmd;
    delete view.script;
  }
  return sameFields(view, args) ? args : view;
};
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

const firstText = (...values: unknown[]): string => {
  for (const value of values) {
    const text = singleLine(value);
    if (text) return text;
  }
  return "";
};

const subject = (name: string, args: unknown): string => {
  const path = firstText(field(args, "path"), field(args, "file_path"));
  if (!builtinNames.has(name)) return firstText(field(args, "command"), path, field(args, "query"), field(args, "pattern"), field(args, "action"));
  if (isShell(name)) return firstText(field(args, "command"), field(args, "cmd"), field(args, "script")) || "…";
  const query = firstText(field(args, "pattern"), field(args, "query")) || "…";
  return name === "grep" || name === "find" ? query + (path ? ` in ${path}` : "") : path || (name === "ls" ? "." : "…");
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
  private headerCache?: { width: number; available: number; pad: number; lines: string[] };
  private versionSnapshot?: readonly unknown[];
  private bounds = { x: 0, y: 0, width: 0, height: 0 };
  child?: Component;
  downstream?: Component;
  version?: PreviewVersion;
  drawState?: PreviewDrawState;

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

  readonly clearBody = (): void => { this.cache = undefined; };

  private syncVersion(): void {
    const next = this.version?.() ?? [];
    const previous = this.versionSnapshot;
    if (previous && sameKey(previous, next)) return;
    this.versionSnapshot = [...next];
    this.cache = undefined;
    this.headerCache = undefined;
    bestEffort(() => this.child?.invalidate());
  }

  readonly render = (width: number): string[] => this.renderWidth(columns(width));
  private readonly renderWidth = (width: number): string[] => {
    if (!width) return [];
    this.syncVersion();
    return this.cache?.width === width ? this.cache.lines : this.renderLines(width);
  };

  private headerLines(width: number, available: number, pad: number): string[] {
    if (!this.header) return [];
    const cached = this.headerCache;
    if (cached && cached.width === width && cached.available === available && cached.pad === pad) return cached.lines;
    const lines = [" ".repeat(pad) + truncateToWidth(this.header(), available, "…")];
    this.headerCache = { width, available, pad, lines };
    return lines;
  }

  private readonly renderLines = (width: number): string[] => rescue(() => {
    const padding = Number.isFinite(this.context.outputPad) ? Math.max(0, Math.floor(this.context.outputPad)) : 0;
    const pad = Math.min(padding, Math.floor((width - 1) / 2));
    const available = width - pad * 2;
    const indent = Math.min(4, available - 1);
    const bodyWidth = available - indent;
    const prefix = " ".repeat(pad) + this.theme.fg("dim", this.theme.fg("accent", "  │ ".slice(0, indent)));
    const lines = this.context.expanded ? this.draw(bodyWidth) : [];
    const header = this.headerLines(width, available, pad);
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
    this.headerCache = undefined;
    if (this.drawState) this.drawState.body = undefined;
    bestEffort(() => this.child?.invalidate()); // invalidation is best effort.
  };
}

function preview(
  context: RenderContext,
  theme: Theme,
  draw: Preview["draw"],
  header?: Preview["header"],
  render?: (last: Component | undefined) => Component | undefined,
  version?: PreviewVersion,
): Preview {
  const component = context.lastComponent instanceof Preview ? context.lastComponent : new Preview(draw, context, theme, header);
  component.downstream = component.context.toolCallId === context.toolCallId ? component.downstream : undefined;
  const child = render ? attempt(() => render(component.downstream), undefined) : undefined;
  component.downstream = render ? child : component.downstream;
  component.draw = child ? (width) => rescue(() => child.render(width), () => {
    component.downstream = component.child = undefined;
    return draw(width);
  }) : draw;
  Object.assign(component, { context, theme, header, child: context.expanded ? child : undefined, version });
  if (render) component.clearBody();
  return component;
}

const errorPreview = (context: RenderContext, theme: Theme, name: string): Preview =>
  preview(context, theme, () => [], () => fallbackHeader(name, theme, context), undefined,
    () => [context.args, context.isPartial, context.isError, theme, name]);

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
  pi.on("session_start", () => {
    // keep the built-in labels when a contributor cannot be collected.
    bestEffort(() => Object.assign(providers, { labelFor: collectToolLabels(pi) }));
    bestEffort(() => Object.assign(providers, { receiptFor: collectShellReceipts(pi) }));
  });
  pi.registerToolRenderer((name, next) => {
    const downstream = next();
    const resolve = (args: unknown, allowed: boolean): [ShellEditReceipt | undefined, ToolLabel | undefined] => {
      const receipt = allowed ? attempt(() => providers.receiptFor(name, args), undefined) : undefined;
      return [receipt, receipt || !allowed ? undefined : attempt(() => providers.labelFor(name, args), undefined)];
    };
    type CallRenderer = NonNullable<ToolRenderers["renderCall"]>;
    type ResultRenderer = NonNullable<ToolRenderers["renderResult"]>;
    type FallbackSlot<T> = { toolCallId: string; component: T };
    const fallbackState = (context: RenderContext): object | undefined => {
      const state: unknown = context.state;
      return state !== null && (typeof state === "object" || typeof state === "function") ? state : undefined;
    };
    const disabledShells = new WeakMap<object, FallbackSlot<NativeShellCall>>();
    const disabledCalls = new WeakMap<object, FallbackSlot<Component>>();
    const disabledResults = new WeakMap<object, FallbackSlot<Component>>();
    const disabledShellCall: CallRenderer = (args: unknown, theme, context: RenderContext) => {
      const view = shellArgumentView(name, args);
      const state = fallbackState(context);
      const cached = state ? disabledShells.get(state) : undefined;
      const sameExecution = cached === undefined || cached.toolCallId === context.toolCallId;
      const previous = sameExecution && context.lastComponent instanceof NativeShellCall
        ? context.lastComponent
        : cached?.toolCallId === context.toolCallId ? cached.component : undefined;
      const component = previous ?? new NativeShellCall();
      if (state) disabledShells.set(state, { toolCallId: context.toolCallId, component });
      component.native = attempt(() => downstream?.renderCall?.(view, theme, { ...context, args: view, lastComponent: component.native }), undefined);
      const [receipt, label] = resolve(view, context.argsComplete && !context.expanded);
      component.clear();
      component.addChild(receipt
        ? new Text(receiptHeader(receipt, theme, context), 0, 0)
        : label ? new Text(labelHeader(label, theme, context), 0, 0)
          : component.native ?? new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0));
      return component;
    };
    const disabledCall: CallRenderer | undefined = !isShell(name) && downstream?.renderCall
      ? (args, theme, context) => {
        const state = fallbackState(context);
        const cached = state ? disabledCalls.get(state) : undefined;
        const previous = cached?.toolCallId === context.toolCallId ? cached.component : state ? undefined : context.lastComponent;
        const component = downstream.renderCall!(args, theme, { ...context, lastComponent: previous });
        if (state) disabledCalls.set(state, { toolCallId: context.toolCallId, component });
        return component;
      }
      : undefined;
    const downstreamResult = downstream?.renderResult;
    const disabledResult: ResultRenderer | undefined = downstreamResult
      ? (result, options, theme, context) => {
        const view = isShell(name) ? shellArgumentView(name, context.args) : context.args;
        const state = fallbackState(context);
        const cached = state ? disabledResults.get(state) : undefined;
        const previous = cached?.toolCallId === context.toolCallId ? cached.component : state ? undefined : context.lastComponent;
        const component = downstreamResult(result, options, theme, { ...context, args: view, lastComponent: previous });
        if (state) disabledResults.set(state, { toolCallId: context.toolCallId, component });
        return component;
      }
      : isShell(name)
        ? (result) => new Text(sanitizeTerminal(textOutput(result)), 0, 0)
        : undefined;
    const builtin = builtinNames.has(name);
    const nativeCall = usesNativeBuiltinRenderer(name, "renderCall", downstream);
    const nativeResult = usesNativeBuiltinRenderer(name, "renderResult", downstream);
    const editCount = (context: RenderContext): string | undefined =>
      context.state && typeof context.state === "object" ? editCounts.get(context.state) : undefined;
    const previewCall: CallRenderer = (args: unknown, theme, context: RenderContext) => {
        const view = shellArgumentView(name, args);
        const detail = subject(name, args);
        const [receipt, label] = resolve(view, context.argsComplete);
        const header = (): string => {
          if (receipt) return receiptHeader(receipt, theme, context);
          const counts = editCount(context);
          const glyph = statusGlyph(theme, context);
          return label ? `${labelHeader(label, theme, context)}${counts ? ` ${colorCounts(counts, theme)}` : ""}`
            : isShell(name) ? `${glyph} ${theme.fg("accent", detail)}`
              : `${glyph} ${toolTitle(theme, singleLine(name) || "Tool")}${detail ? ` ${theme.fg("dim", detail)}` : ""}${counts ? ` ${colorCounts(counts, theme)}` : ""}`;
        };
        const version: PreviewVersion = () => [
          args, detail, context.toolCallId, context.state, context.cwd, context.executionStarted, context.argsComplete,
          context.isPartial, context.expanded, context.showImages, context.isError, context.durationMs, context.outputPad, theme,
          receipt?.kind, receipt?.tool, receipt?.path, receipt?.added, receipt?.removed, label?.name, label?.detail, editCount(context),
        ];
        return rescue(() => preview(context, theme, () => [], header, !nativeCall && (!builtin || context.expanded)
          ? (lastComponent: Component | undefined) => downstream?.renderCall?.(view, theme, { ...context, args: view, lastComponent })
          : undefined, version), () => errorPreview(context, theme, name));
    };
    const previewResult: ResultRenderer = (result: Result, options, theme, context: RenderContext) => {
        const view = shellArgumentView(name, context.args);
        if (name === "edit" && context.state && typeof context.state === "object") {
          const diff: unknown = field(result.details, "diff");
          const counts = !context.isError && typeof diff === "string" ? (() => {
            let added = 0;
            let removed = 0;
            for (const match of diff.matchAll(/^([+-])\s*\d+ /gm)) {
              if (match[1] === "+") added++;
              else removed++;
            }
            return `+${added} -${removed}`;
          })() : undefined;
          if (counts) editCounts.set(context.state, counts);
          else editCounts.delete(context.state);
        }
        const version: PreviewVersion = () => [
          result.content, result.details, field(result, "isError"), context.args, context.toolCallId, context.state, context.cwd,
          context.executionStarted, context.argsComplete, context.isPartial, context.expanded, context.showImages,
          context.isError, context.durationMs, context.outputPad, options.expanded, options.isPartial, theme,
        ];
        const previous = context.lastComponent;
        const drawState: PreviewDrawState = previous instanceof Preview && previous.context.toolCallId === context.toolCallId && previous.drawState
          ? previous.drawState : {};
        const component = rescue(() => preview(context, theme, (width) => {
          const appearance = (): string[] => {
            const args: unknown = view;
            const hasImage = Array.isArray(result.content) && result.content.some((block: unknown) => field(block, "type") === "image");
            const isCode = !context.isError && !hasImage && (name === "read" || name === "write");
            const diffText = !context.isError && name === "edit" && typeof field(result.details, "diff") === "string"
              ? sanitizeTerminal(field(result.details, "diff")).replace(/\n$/, "")
              : undefined;
            const raw = name === "write" && isCode && !options.isPartial && typeof field(args, "content") === "string" ? field(args, "content") as string : textOutput(result);
            const [bodyText, remaining] = name === "read" && isCode ? readPreview(sanitizeTerminal(raw), result) : [sanitizeTerminal(raw), 0];
            const bodyLines = linesOf(bodyText);
            const displayLines = bodyLines.length ? bodyLines : context.isError ? ["tool failed"] : hasImage ? ["Image"] : [];
            const start = name === "read" ? count(field(args, "offset")) || 1 : 1;
            const digits = String(start + Math.max(0, displayLines.length - 1)).length;
            const path = firstText(field(args, "path"), field(args, "file_path"));
            const rendered = diffText !== undefined ? linesOf(renderDiff(diffText, {
              filePath: path,
            }))
              : isCode && displayLines.length ? highlightCode(displayLines.join("\n"),
                getLanguageFromPath(path)).map((line, index) =>
                `${theme.fg("dim", String(start + index).padStart(digits) + "  ")}${line}`)
              : displayLines.map((line) => theme.fg(context.isError ? "error" : "toolOutput", line));
            const unsupportedBy = name === "read" ? singleLine(field(result.details, "imageUnsupportedByModel")) : "";
            return [...rendered,
              ...(unsupportedBy ? [theme.fg("warning", `[${unsupportedBy} does not support images; it saw a placeholder instead]`)] : []),
              ...(remaining > 0 ? [theme.fg("dim", `…(${remaining} unread lines in file)`)] : [])];
          };
          const key = [result.content, result.details, field(result, "isError"), context.args, context.isPartial, context.isError, options.isPartial, theme];
          const cached = drawState.body && sameKey(drawState.body.key, key) ? drawState.body : (drawState.body = { key, lines: appearance() });
          return cached.lines.flatMap((line) => wrapTextWithAnsi(line, width));
        }, undefined, !nativeResult && (!builtin || options.expanded)
          ? (lastComponent: Component | undefined) => downstream?.renderResult?.(result, options, theme, { ...context, args: view, lastComponent })
          : undefined, version), () => errorPreview(context, theme, name));
        component.drawState = drawState;
        return component;
    };
    return {
      renderShell: enabled() ? "self" : downstream?.renderShell,
      get renderCall() { return enabled() ? previewCall : isShell(name) ? disabledShellCall : disabledCall; },
      get renderResult() { return enabled() ? previewResult : disabledResult; },
    };
  });
}
