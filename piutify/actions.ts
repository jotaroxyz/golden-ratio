import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { SessionGuard } from "../session-facts.ts";
import type { SidebarProjects, SidebarSession } from "./projects.ts";
import { viewSidebarSession, type SidebarAction } from "./sidebar.ts";
import { openProjectTerminal } from "./terminal.ts";

/** Every level the host supports, derived from the host itself through a full-capability model. */
const ALL_THINKING_LEVELS = getSupportedThinkingLevels({
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh", max: "max" },
} as unknown as Model<never>);

export interface PiutifyActionDeps {
  pi: ExtensionAPI;
  projects: SidebarProjects;
  session: SessionGuard;
}

export interface ActionOptions {
  /** Called once a preview has rendered, so the session controller can acknowledge it. */
  onViewed?: (session: SidebarSession) => void;
}

/** Interaction executor; the session controller owns its dispatch and resulting state changes. */
export class PiutifyActions {
  constructor(private readonly deps: PiutifyActionDeps) {}

  async perform(action: SidebarAction, ctx: ExtensionContext, options: ActionOptions = {}): Promise<void> {
    const session = this.deps.session.identity();
    const current = () => this.deps.session.isCurrent(session);
    switch (action.type) {
      case "model": {
        const models = ctx.scopedModels.length ? ctx.scopedModels.map(({ model }) => model) : ctx.modelRegistry.getAvailable();
        const labels = models.map((model) => `${model.provider}/${model.id}`);
        const choice = await ctx.ui.select("model", labels);
        const selected = models.find((_model, index) => labels[index] === choice);
        if (selected && current() && !await this.deps.pi.setModel(selected)) {
          ctx.ui.notify("model authentication unavailable", "warning");
        }
        return;
      }
      case "thinking": {
        const levels = ctx.model ? getSupportedThinkingLevels(ctx.model) : ALL_THINKING_LEVELS;
        const choice = await ctx.ui.select("thinking", [...levels]);
        const level = levels.find((level) => level === choice);
        if (level && current()) this.deps.pi.setThinkingLevel(level);
        return;
      }
      case "terminal":
        await openProjectTerminal(action.cwd);
        return;
      case "project":
      case "session": {
        const target = action.type === "session" ? action.session : action.project;
        const file = target.file;
        if (!file) {
          ctx.ui.notify("session has no saved messages", "info");
          return;
        }
        const viewedSession = action.type === "session" ? action.session : action.project.sessions.find((session) => session.file === file);
        await viewSidebarSession(ctx, file, () => {
          if (!current() || !viewedSession) return;
          options.onViewed?.(viewedSession);
        });
        return;
      }
    }
  }

  async showProjects(ctx: ExtensionContext, options: ActionOptions = {}): Promise<void> {
    const session = this.deps.session.identity();
    const rows = await this.deps.projects.read();
    if (!this.deps.session.isCurrent(session)) return;
    const choice = await ctx.ui.select("projects", rows.map((project) => project.cwd));
    const project = rows.find((project) => project.cwd === choice);
    if (project && this.deps.session.isCurrent(session)) await this.perform({ type: "project", project }, ctx, options);
  }
}
