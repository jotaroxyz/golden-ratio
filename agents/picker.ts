import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  SelectList, truncateToWidth, wrapTextWithAnsi,
  type SelectItem,
} from "@earendil-works/pi-tui";
import type { Persona } from "./personas.ts";
import { borderText, frameRow } from "../tui/chrome.ts";
import { singleLine } from "../tui/text.ts";

const OVERLAY_MAX_HEIGHT = "85%";
const overlayBudget = (rows: number): number =>
  Math.max(1, Math.min(rows, Math.floor((rows * 85) / 100)));

export async function pickPersona(
  ctx: ExtensionCommandContext, personas: Persona[], current?: string, title = "persona",
): Promise<string | undefined> {
  const items: SelectItem[] = [
    { value: "", label: "(none)" },
    ...personas.map((persona) => ({ value: persona.name, label: singleLine(persona.name), description: singleLine(persona.description) })),
  ];
  if (ctx.mode !== "tui") {
    const used = new Set<string>();
    const labels = items.map((item) => {
      const base = `${item.label}${item.description ? ` — ${item.description}` : ""}`;
      let label = base;
      for (let count = 2; used.has(label); count++) label = `${base} (${count})`;
      used.add(label);
      return label;
    });
    const selected = await ctx.ui.select(title, labels);
    const index = selected === undefined ? -1 : labels.indexOf(selected);
    return index === -1 ? undefined : items[index]?.value;
  }
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    let view: { list: SelectList; rows: number } | undefined;
    function sync(): SelectList {
      const available = Math.max(0, overlayBudget(tui.terminal.rows) - 2);
      let rows = 1;
      if (available > 0) {
        rows = Math.min(8, items.length, available);
        while (rows > 1 && rows < items.length && rows + 1 > available) rows--;
      }
      if (view?.rows === rows) return view.list;
      const selected = view?.list.getSelectedItem()?.value ?? current ?? "";
      const list = new SelectList(items, rows, {
        selectedPrefix: (text: string) => theme.bold(theme.fg("text", text)),
        selectedText: (text: string) => theme.bold(theme.fg("text", text)),
        description: theme.fg.bind(theme, "muted"),
        scrollInfo: theme.fg.bind(theme, "dim"),
        noMatch: theme.fg.bind(theme, "dim"),
      }, { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 28 });
      list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === selected)));
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      view = { list, rows };
      return list;
    }
    return {
      capturesViewportInput: true,
      render(width: number): string[] {
        const list = sync();
        if (width < 8) return [truncateToWidth(title, width)];
        const budget = overlayBudget(tui.terminal.rows);
        const inner = width - 2;
        const contentWidth = Math.max(1, inner - 4);
        const border = (text: string) => theme.fg("dim", text);
        const row = (text: string) => frameRow(theme, [truncateToWidth(`  ${text}`, inner, "…", true)]);
        const header = border("╭") + borderText(theme, inner, theme.bold(theme.fg("text", title))) + border("╮");
        const controls = `${keys.getKeys("tui.select.confirm").join("/")} select · ${keys.getKeys("tui.select.cancel").join("/")} cancel`;
        const footer = border("╰") + borderText(theme, inner, "", theme.fg("muted", controls)) + border("╯");
        const available = Math.max(0, budget - 2);
        const body: string[] = [];
        if (available > 0) {
          const listLines = list.render(contentWidth).map(row).slice(0, available);
          body.push(...listLines);
          const remaining = available - listLines.length;
          const description = list.getSelectedItem()?.description;
          if (description && remaining > 0) {
            const preview = wrapTextWithAnsi(description, contentWidth);
            if (remaining >= 2) {
              body.push(row(""));
              for (const line of preview.slice(0, remaining - 1)) body.push(row(theme.fg("muted", line)));
            } else {
              for (const line of preview.slice(0, remaining)) body.push(row(theme.fg("muted", line)));
            }
          }
        }
        const lines = [header, ...body, footer];
        return lines.length > budget ? lines.slice(lines.length - budget) : lines;
      },

      handleInput(data: string): void {
        sync().handleInput(data);
        tui.requestRender();
      },

      invalidate(): void {
        view?.list.invalidate();
      },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "76%", maxHeight: OVERLAY_MAX_HEIGHT } });
}
