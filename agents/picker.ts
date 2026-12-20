import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  SelectList, truncateToWidth, wrapTextWithAnsi,
  type SelectItem,
} from "@earendil-works/pi-tui";
import type { Persona } from "./personas.ts";
import { borderText, frameRow } from "../tui/chrome.ts";

export async function pickPersona(
  ctx: ExtensionCommandContext, personas: Persona[], current?: string, title = "persona",
): Promise<string | undefined> {
  const items: SelectItem[] = [
    { value: "", label: "(none)" },
    ...personas.map((persona) => ({ value: persona.name, label: persona.name, description: persona.description.replace(/\s+/g, " ").trim() })),
  ];
  if (ctx.mode !== "tui") {
    const labels = items.map((item) => `${item.label}${item.description ? ` — ${item.description}` : ""}`);
    const choice = await ctx.ui.select(title, labels);
    return choice === undefined ? undefined : items[labels.indexOf(choice)]?.value;
  }
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    let view: { list: SelectList; rows: number } | undefined;
    let contentWidth = 0;
    const highlight = (text: string) => theme.bold(theme.fg("text", text));
    const listTheme = {
      selectedPrefix: highlight, selectedText: highlight,
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("dim", text),
    };
    const sync = () => {
      const rows = Math.max(1, Math.min(8, items.length, Math.floor(tui.terminal.rows * 0.8) - 7));
      if (view?.rows === rows) return view.list;
      const selected = view?.list.getSelectedItem()?.value ?? current ?? "";
      const list = new SelectList(items, rows, listTheme, { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 28 });
      list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === selected)));
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      view = { list, rows };
      return list;
    };
    return {
      capturesViewportInput: true,
      render(width: number): string[] {
        const list = sync();
        if (width < 8) return [truncateToWidth(title, width)];
        const inner = width - 2;
        contentWidth = Math.max(1, inner - 4);
        const border = (text: string) => theme.fg("dim", text);
        const row = (text: string) => frameRow(theme, [truncateToWidth(`  ${text}`, inner, "…", true)]);
        const lines = [border("╭") + borderText(theme, inner, theme.bold(theme.fg("text", title))) + border("╮")];
        lines.push(...list.render(contentWidth).map(row));
        const description = list.getSelectedItem()?.description;
        if (description) {
          lines.push(row(""));
          const preview = wrapTextWithAnsi(description, contentWidth);
          const available = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - lines.length - 1);
          for (const line of preview.slice(0, available)) lines.push(row(theme.fg("muted", line)));
        }
        const controls = `${keys.getKeys("tui.select.confirm").join("/")} select · ${keys.getKeys("tui.select.cancel").join("/")} cancel`;
        lines.push(border("╰") + borderText(theme, inner, "", theme.fg("muted", controls)) + border("╯"));
        return lines;
      },
      handleInput(data: string): void { sync().handleInput(data); tui.requestRender(); },
      invalidate(): void { view?.list.invalidate(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "76%", maxHeight: "85%" } });
}
