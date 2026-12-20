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

  constructor(private readonly deps: PanelControllerDeps) {}

  async open(ctx: ExtensionCommandContext): Promise<void> {
    this.deps.coordinator.warmUsage();
    const existing = this.panel;
    const panel = existing && !existing.closed()
      ? existing
      : await startPanel({
        state: () => this.deps.coordinator.panelState(),
        save: (body) => this.deps.coordinator.panelSave(body),
        source: (body) => this.deps.coordinator.panelSource(body),
        widget: (body) => this.deps.coordinator.panelWidget(body),
        reconnect: () => {
          void this.deps.coordinator.reconnectPresence().catch(this.deps.reportError);
        },
      });
    this.panel = panel;
    const url = panel.url;
    ctx.ui.notify(openBrowser(url) ? `flex panel opened · ${url}` : `open ${url}`, "info");
  }

  close(): void {
    this.panel?.close();
    this.panel = undefined;
  }
}
