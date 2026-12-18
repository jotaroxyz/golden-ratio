import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contributeSettings } from "../settings.ts";
import type { PiutifyActions } from "./actions.ts";
import { parseConversationWidth, type PiutifyConfig, type PiutifyConfigStore } from "./config.ts";
import type { SessionService } from "./session-service.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";

export interface PiutifyCommandDeps {
  pi: ExtensionAPI;
  config: PiutifyConfigStore;
  sidebar: SidebarService;
  actions: PiutifyActions;
  session: SessionService;
  terminal: TerminalService;
}

export function registerPiutifySettings(deps: PiutifyCommandDeps): void {
  const { pi, config: configStore, sidebar, actions, session, terminal } = deps;

  const setSidebar = async (enabled: boolean): Promise<void> => {
    await configStore.setSidebar(enabled);
    if (session.context()) sidebar.sync();
    if (enabled && sidebar.tooNarrow()) session.context()?.ui.notify("piutify: sidebar needs at least 100 columns", "warning");
  };

  const setConversation = async (
    patch: Partial<Pick<PiutifyConfig, "centerConversation" | "conversationWidth">>,
  ): Promise<void> => {
    await configStore.setConversation(patch);
    terminal.invalidate();
    terminal.requestRender();
  };

  const setConversationWidth = async (value: string): Promise<void> => {
    await setConversation({ conversationWidth: parseConversationWidth(value) });
  };

  const toggled = (args: string, current: boolean) => args === "on" || (args !== "off" && !current);

  contributeSettings(pi, () => {
    const config = configStore.get();
    return [
      {
        id: "piutify.sidebar",
        label: config.sidebar ? `sidebar on${sidebar.tooNarrow() ? " · needs 100+ columns" : ""}` : "sidebar off",
        open: () => setSidebar(!config.sidebar),
        run: (args) => setSidebar(toggled(args, config.sidebar)),
      },
      {
        id: "piutify.center",
        label: `center conversation ${config.centerConversation ? "on" : "off"}`,
        open: () => setConversation({ centerConversation: !config.centerConversation }),
        run: (args) => setConversation({ centerConversation: toggled(args, config.centerConversation) }),
      },
      {
        id: "piutify.width",
        label: `conversation width ${config.conversationWidth}`,
        open: async (ctx) => {
          const value = await ctx.ui.input("conversation width", String(config.conversationWidth));
          if (value !== undefined) await setConversationWidth(value);
        },
        run: (args) => setConversationWidth(args),
      },
      {
        id: "piutify.projects",
        label: "projects",
        open: (ctx) => actions.showProjects(ctx),
        run: (_args, ctx) => actions.showProjects(ctx),
      },
      {
        id: "piutify.prompt",
        label: `minimal prompt ${config.minimalPrompt ? "on" : "off"}`,
        open: async () => {
          await configStore.toggleMinimalPrompt();
          session.applyEditor();
        },
      },
      {
        id: "piutify.previews",
        label: `tool previews ${config.toolPreviews ? "on" : "off"}`,
        open: async () => {
          await configStore.toggleToolPreviews();
        },
      },
    ];
  });

  pi.registerShortcut("ctrl+shift+b", {
    description: "focus piutify sidebar",
    handler: async () => {
      const ctx = session.context();
      const component = sidebar.component();
      const tui = terminal.tui;
      if (!ctx || !component || tui?.hasOverlay()) return;
      if (component.focused) {
        sidebar.unfocus();
        return;
      }
      if (!configStore.get().sidebar) await setSidebar(true);
      if (!sidebar.visible()) return;
      tui?.setFocus(component);
      tui?.requestRender();
    },
  });
}
