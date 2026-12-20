import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { openBrowser } from "../web.ts";
import type { FlexCoordinator } from "./activity-service.ts";
import { startPanel, type Panel } from "./web/server.ts";

export interface PanelControllerDeps {
  coordinator: FlexCoordinator;
  reportError: (error: unknown) => void;
}

/** Owns the browser panel process and forwards its routes to the Flex coordinator. */
export class PanelController {
  private panel?: Panel;
  private opening?: Promise<Panel>;
  private generation = 0;

  constructor(private readonly deps: PanelControllerDeps) {}

  async open(ctx: ExtensionCommandContext): Promise<void> {
    this.deps.coordinator.warmUsage();
    const generation = this.generation;
    const opening = this.opening ??= this.start(generation);
    let panel: Panel;
    try {
      panel = await opening;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
    if (generation !== this.generation || panel.closed()) return;
    const url = panel.url;
    ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
  }

  private async start(generation: number): Promise<Panel> {
    const existing = this.panel;
    if (existing && !existing.closed()) return existing;
    const panel = await startPanel({
      state: () => this.deps.coordinator.panelState(),
      save: (body) => this.deps.coordinator.panelSave(body),
      source: (body) => this.deps.coordinator.panelSource(body),
      widget: (body) => this.deps.coordinator.panelWidget(body),
      reconnect: () => {
        void this.deps.coordinator.reconnectPresence().catch(this.deps.reportError);
      },
    });
    if (generation !== this.generation) {
      panel.close();
      return panel;
    }
    this.panel = panel;
    return panel;
  }

  close(): void {
    this.generation++;
    this.opening = undefined;
    this.panel?.close();
    this.panel = undefined;
  }
}
