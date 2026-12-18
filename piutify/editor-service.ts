import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { PiutifyEditor } from "./editor.ts";

type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

export class EditorService {
  private previousEditor: { factory: EditorFactory | undefined } | undefined;
  private readonly editorFactory: EditorFactory;

  constructor(private readonly getRenderTheme: () => Theme) {
    this.editorFactory = (tui, theme, keys) => new PiutifyEditor(tui, theme, keys, getRenderTheme);
  }

  apply(ctx: ExtensionContext, minimalPrompt: boolean): void {
    const current = ctx.ui.getEditorComponent();
    if (minimalPrompt && current !== this.editorFactory) {
      ctx.ui.setEditorComponent(this.editorFactory);
      this.previousEditor = { factory: current };
    } else if (!minimalPrompt && this.previousEditor) {
      if (current === this.editorFactory) ctx.ui.setEditorComponent(this.previousEditor.factory);
      this.previousEditor = undefined;
    }
  }

  reset(): void {
    this.previousEditor = undefined;
  }
}
