import type { Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex, type RgbColor, type Terminal, type TerminalColors } from "@earendil-works/pi-tui";

const osc = (code: number, color?: string) => `\x1b]${code}${color ? `;${color}` : ""}\x07`;
const rgb = (color: RgbColor) => `#${[color.r, color.g, color.b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;

// theme files color panels; osc 10/11 color the terminal canvas between them.
export class TerminalCanvas {
  private applied?: string;

  constructor(private readonly terminal: Terminal, private readonly original: TerminalColors) {}

  apply(theme: Theme): void {
    if (theme.name !== "piutify-dark" && theme.name !== "piutify-light") {
      this.restore();
      return;
    }
    const sequence = osc(10, colorToHex(theme.colors.text)) + osc(11, colorToHex(theme.colors.toolSuccessBg));
    if (sequence === this.applied) return;
    try { this.terminal.write(sequence); } catch { return; }
    this.applied = sequence;
  }

  restore(): void {
    if (!this.applied) return;
    const sequence = (this.original.foreground ? osc(10, rgb(this.original.foreground)) : osc(110)) +
      (this.original.background ? osc(11, rgb(this.original.background)) : osc(111));
    this.applied = undefined;
    try { this.terminal.write(sequence); } catch { /* the terminal may already be closed. */ }
  }
}
