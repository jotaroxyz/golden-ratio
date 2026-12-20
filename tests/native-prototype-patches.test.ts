import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AssistantMessageComponent,
  CustomEditor,
  ToolExecutionComponent,
  UserMessageComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, TuiAltScreen, TuiMainScreen, type TUI } from "@earendil-works/pi-tui";
import { installConversationColumn } from "../piutify/conversation.ts";
import { installCompactDock } from "../piutify/dock.ts";
import { installThinkingPanels } from "../piutify/thinking.ts";
import { installCollapsedToolImages } from "../piutify/tools.ts";
import { installUserPrompts } from "../piutify/user.ts";
import { installHistory } from "../qol/history.ts";

test("multi-patch install and restore cycles leave prototypes and instances pristine", async () => {
  const root = await mkdtemp(join(tmpdir(), "golden-ratio-seams-patch-"));
  const theme = {} as unknown as Theme;
  const targets = [
    { name: "assistant.updateContent", object: AssistantMessageComponent.prototype, key: "updateContent" },
    { name: "tool.updateDisplay", object: ToolExecutionComponent.prototype, key: "updateDisplay" },
    { name: "user.rebuild", object: UserMessageComponent.prototype, key: "rebuild" },
    { name: "editor.addToHistory", object: CustomEditor.prototype, key: "addToHistory" },
    { name: "editor.handleInput", object: CustomEditor.prototype, key: "handleInput" },
    { name: "dock.mount", object: TuiAltScreen.prototype, key: "setLayoutRoot" },
    { name: "dock.render", object: TuiMainScreen.prototype, key: "render" },
  ] as const;
  const originals = targets.map((target) => Object.getOwnPropertyDescriptor(target.object, target.key));
  try {
    const cycle = (installReverse: boolean, restoreReverse: boolean, label: string) => {
      const editor = new Container();
      const sidebar = new Container();
      const children = Array.from({ length: 7 }, () => new Container());
      const tui = {
        mode: "regular",
        children,
        terminal: { columns: 120, rows: 24 },
        requestRender: () => {},
      } as unknown as TUI;
      const instanceTargets = [
        { object: editor, key: "render" },
        { object: editor, key: "handleMouse" },
        { object: children[3]!, key: "render" },
        { object: children[3]!, key: "handleMouse" },
      ] as const;
      const instanceOriginals = instanceTargets.map((target) => Object.getOwnPropertyDescriptor(target.object, target.key));
      const installs: (() => () => void)[] = [
        () => installCollapsedToolImages(() => true),
        () => installThinkingPanels(() => theme),
        () => installUserPrompts(() => theme, () => []),
        () => installHistory(join(root, `history-${label}.jsonl`), () => {}),
        () => installConversationColumn(editor, () => 40),
        () => installCompactDock(tui, { component: sidebar, enabled: () => true }),
      ];
      const ordered = installReverse ? [...installs].reverse() : installs;
      const disposers: (() => void)[] = [];
      try {
        for (const install of ordered) disposers.push(install());
        targets.forEach((target, index) => {
          const current = Object.getOwnPropertyDescriptor(target.object, target.key);
          assert.notEqual(current?.value, originals[index]?.value, `${target.name} installed during ${label}`);
        });
        instanceTargets.forEach((target, index) => {
          assert.notEqual(Object.getOwnPropertyDescriptor(target.object, target.key), instanceOriginals[index], `instance method installed during ${label}`);
        });
      } finally {
        if (restoreReverse) disposers.reverse();
        for (const dispose of disposers) dispose();
      }
      targets.forEach((target, index) => {
        assert.deepEqual(Object.getOwnPropertyDescriptor(target.object, target.key), originals[index], `${target.name} restored in ${label}`);
      });
      instanceTargets.forEach((target, index) => {
        assert.deepEqual(Object.getOwnPropertyDescriptor(target.object, target.key), instanceOriginals[index], `instance method restored in ${label}`);
      });
    };
    cycle(false, false, "forward-forward");
    cycle(false, true, "forward-reverse");
    cycle(true, false, "reverse-forward");
    cycle(true, true, "reverse-reverse");
    cycle(false, true, "repeat-one");
    cycle(true, true, "repeat-two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
