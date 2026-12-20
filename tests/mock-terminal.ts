import type { Terminal } from "@earendil-works/pi-tui";

/** Minimal Terminal for native pi-tui screens in tests. */
export class MockTerminal implements Terminal {
  columns = 80;
  rows = 16;
  kittyProtocolActive = false;
  writes: string[] = [];
  input: (data: string) => void = () => {};
  resize: () => void = () => {};
  start(input: (data: string) => void, resize: () => void) { this.input = input; this.resize = resize; }
  stop() {}
  async drainInput() {}
  write(data: string) { this.writes.push(data); }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}
