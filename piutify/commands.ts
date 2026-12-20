import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contributeSettings, toggleSetting } from "../settings.ts";
import { parseConversationWidth, type PiutifyConfig, type PiutifyConfigStore } from "./config.ts";
import type { SessionService } from "./session-service.ts";
import type { SidebarService } from "./sidebar-service.ts";
import type { TerminalService } from "./terminal-service.ts";

export interface PiutifyCommandDeps {
  pi: ExtensionAPI;
  config: PiutifyConfigStore;
  sidebar: SidebarService;
  session: SessionService;
  terminal: TerminalService;
}

export function registerPiutifySettings(deps: PiutifyCommandDeps): void {
  const { pi, config: configStore, sidebar, session, terminal } = deps;

  const setSidebar = async (enabled: boolean): Promise<void> => {
    await configStore.setSidebar(enabled);
    if (session.context()) session.syncSidebar();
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

  contributeSettings(pi, () => {
    const config = configStore.get();
    return [
      toggleSetting({
        id: "piutify.sidebar",
        label: (on) => on ? `sidebar on${sidebar.tooNarrow() ? " · needs 100+ columns" : ""}` : "sidebar off",
        get: () => configStore.get().sidebar,
        set: (enabled) => setSidebar(enabled),
      }),
      toggleSetting({
        id: "piutify.center",
        label: (on) => `center conversation ${on ? "on" : "off"}`,
        get: () => configStore.get().centerConversation,
        set: (enabled) => setConversation({ centerConversation: enabled }),
      }),
      {
        id: "piutify.width",
        label: `conversation width ${config.conversationWidth}`,
        open: async (ctx) => {
          const value = await ctx.ui.input("conversation width", String(configStore.get().conversationWidth));
          if (value !== undefined) await setConversationWidth(value);
        },
        run: (args) => setConversationWidth(args),
      },
      {
        id: "piutify.projects",
        label: "projects",
        open: (ctx) => session.showProjects(ctx),
        run: (_args, ctx) => session.showProjects(ctx),
      },
      toggleSetting({
        id: "piutify.prompt",
        label: (on) => `minimal prompt ${on ? "on" : "off"}`,
        get: () => configStore.get().minimalPrompt,
        set: async (enabled) => {
          await configStore.setMinimalPrompt(enabled);
          session.applyEditor();
        },
      }),
      toggleSetting({
        id: "piutify.previews",
        label: (on) => `tool previews ${on ? "on" : "off"}`,
        get: () => configStore.get().toolPreviews,
        set: (enabled) => configStore.setToolPreviews(enabled),
      }),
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
