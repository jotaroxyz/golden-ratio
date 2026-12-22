import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { contributeSettings } from "../settings.ts";
import settings from "./index.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Selection = { title: string; labels: string[]; choice?: string };

function fixture(selections: Selection[] = []) {
  const commands = new Map<string, Command>();
  const notifications: { message: string; type: string }[] = [];
  const pi = {
    events: new EventEmitter(),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
  } as unknown as ExtensionAPI;
  const ctx = {
    hasUI: true,
    ui: {
      async select(title: string, labels: string[]) {
        const next = selections.shift();
        assert.ok(next, `unexpected menu: ${title}`);
        assert.equal(title, next.title);
        assert.deepEqual(labels, next.labels);
        return next.choice;
      },
      notify: (message: string, type: string) => { notifications.push({ message, type }); },
    },
  } as unknown as ExtensionCommandContext;
  settings(pi);
  return { pi, ctx, commands, notifications };
}

for (const alias of ["gr", "golden-ratio"]) {
  test(`${alias} groups extensions, refreshes toggles, and returns to the main menu on cancellation`, async () => {
    const root = ["qol", "piutify", "agents", "flex", "system prompt"];
    const selections: Selection[] = [
      { title: "golden-ratio", labels: root, choice: "qol" },
      { title: "golden-ratio › qol", labels: ["persistent history on", "shell edit counts on"], choice: "persistent history on" },
      { title: "golden-ratio › qol", labels: ["persistent history off", "shell edit counts on"], choice: "shell edit counts on" },
      { title: "golden-ratio › qol", labels: ["persistent history off", "shell edit counts off"] },
      { title: "golden-ratio", labels: root, choice: "piutify" },
      { title: "golden-ratio › piutify", labels: ["sidebar off"] },
      { title: "golden-ratio", labels: root, choice: "agents" },
      { title: "golden-ratio › agents", labels: ["persona", "default persona"] },
      { title: "golden-ratio", labels: root, choice: "flex" },
    ];
    const app = fixture(selections);
    let history = true;
    let shellEdits = true;
    let flexOpens = 0;
    contributeSettings(app.pi, () => [
      { id: "qol.history", label: `persistent history ${history ? "on" : "off"}`, open: async () => { history = !history; } },
      { id: "qol.shellEdits", label: `shell edit counts ${shellEdits ? "on" : "off"}`, open: async () => { shellEdits = !shellEdits; } },
    ]);
    const unopened = async () => { assert.fail("cancelled selections must not open a setting"); };
    contributeSettings(app.pi, [
      { id: "piutify.sidebar", label: "sidebar off", open: unopened },
      { id: "agents.persona", label: "persona", open: unopened },
      { id: "agents.default", label: "default persona", open: unopened },
      { id: "flex", label: "flex", open: async () => { flexOpens++; } },
      { id: "system-prompt", label: "system prompt", open: unopened },
    ]);
    await app.commands.get(alias)!.handler("", app.ctx);
    assert.equal(history, false);
    assert.equal(shellEdits, false);
    assert.equal(flexOpens, 1);
    assert.deepEqual(selections, []);
    assert.deepEqual(app.notifications, []);
  });
}

test("main menu cancellation and noninteractive requests open no settings", async () => {
  const selections: Selection[] = [{ title: "golden-ratio", labels: ["qol"] }];
  const app = fixture(selections);
  contributeSettings(app.pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => { assert.fail("no setting should open"); },
  }]);
  await app.commands.get("gr")!.handler("", app.ctx);
  app.ctx.hasUI = false;
  await app.commands.get("golden-ratio")!.handler("", app.ctx);
  assert.deepEqual(selections, []);
  assert.deepEqual(app.notifications, []);
});

test("grouped runnable ids keep direct routing and completions through both aliases without UI", async () => {
  const app = fixture();
  app.ctx.hasUI = false;
  const calls: string[] = [];
  contributeSettings(app.pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => { assert.fail("direct actions must call run"); },
    run: async (args, ctx) => { assert.equal(ctx, app.ctx); calls.push(args); },
    getArgumentCompletions: (prefix) => prefix === "o" ? [{ value: "off", label: "off" }] : null,
  }]);
  for (const alias of ["gr", "golden-ratio"]) {
    const command = app.commands.get(alias)!;
    assert.ok(command.getArgumentCompletions);
    assert.deepEqual(command.getArgumentCompletions("qol"), [
      { value: "qol", label: "qol" },
      { value: "qol.history", label: "qol.history" },
    ]);
    assert.deepEqual(command.getArgumentCompletions("qol.history o"), [{ value: "qol.history off", label: "off" }]);
    assert.equal(command.getArgumentCompletions("unknown"), null);
    await command.handler("qol.history off", app.ctx);
  }
  assert.deepEqual(calls, ["off", "off"]);
  assert.deepEqual(app.notifications, []);
});

test("ids without run route to open and stay in menu completions", async () => {
  const app = fixture();
  app.ctx.hasUI = false;
  const calls: string[] = [];
  contributeSettings(app.pi, [{
    id: "agents.persona", label: "persona",
    open: async (ctx) => { assert.equal(ctx, app.ctx); calls.push("agents.persona"); },
  }]);
  for (const alias of ["gr", "golden-ratio"]) {
    const command = app.commands.get(alias)!;
    assert.deepEqual(command.getArgumentCompletions!("agents.p"), [{ value: "agents.persona", label: "agents.persona" }]);
    await command.handler("agents.persona", app.ctx);
  }
  assert.deepEqual(calls, ["agents.persona", "agents.persona"]);
  await app.commands.get("gr")!.handler("agents.nope", app.ctx);
  assert.deepEqual(app.notifications, [{ message: "unknown golden-ratio action: agents.nope", type: "warning" }]);
});

test("grouped action failures use shared error reporting", async () => {
  const app = fixture([
    { title: "golden-ratio", labels: ["qol"], choice: "qol" },
    { title: "golden-ratio › qol", labels: ["persistent history on"], choice: "persistent history on" },
  ]);
  contributeSettings(app.pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => { throw new Error("save failed"); },
  }]);
  await app.commands.get("gr")!.handler("", app.ctx);
  assert.deepEqual(app.notifications, [{ message: "Error: save failed", type: "error" }]);
});

for (const alias of ["gr", "golden-ratio"]) {
  test(`${alias} routes an explicit group name to that group menu and completes groups`, async () => {
    const selections: Selection[] = [{ title: "golden-ratio › piutify", labels: ["sidebar off"] }];
    const app = fixture(selections);
    contributeSettings(app.pi, [
      { id: "piutify.sidebar", label: "sidebar off", open: async () => { assert.fail("cancelled group item must not open"); } },
      { id: "qol.history", label: "persistent history on", open: async () => { assert.fail("other group item must not open"); } },
      { id: "flex", label: "flex", open: async () => { assert.fail("top-level item must not open"); } },
    ]);
    const command = app.commands.get(alias)!;
    assert.deepEqual(command.getArgumentCompletions!("piutify"), [
      { value: "piutify", label: "piutify" },
      { value: "piutify.sidebar", label: "piutify.sidebar" },
    ]);
    await command.handler("piutify", app.ctx);
    assert.deepEqual(selections, []);
    assert.deepEqual(app.notifications, []);
  });
}

test("settings menu may terminate through a stale context without dereferencing it again", async () => {
  const commands = new Map<string, Command>();
  const notifications: { message: string; type: string }[] = [];
  let stale = false;
  let selections = 0;
  const pi = {
    events: new EventEmitter(),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui",
    get hasUI() {
      if (stale) throw new Error("stale context access: hasUI");
      return true;
    },
    ui: {
      async select() {
        selections++;
        return selections === 1 ? "qol" : "persistent history on";
      },
      notify(message: string, type: string) {
        if (stale) throw new Error("stale context access: notify");
        notifications.push({ message, type });
      },
    },
  } as unknown as ExtensionCommandContext;
  settings(pi);
  contributeSettings(pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => { stale = true; },
  }]);
  await commands.get("gr")!.handler("", ctx);
  assert.equal(selections, 2, "menu must stop after the action invalidates its context");
  assert.deepEqual(notifications, []);
});

test("settings reports stale-context action errors as normal termination", async () => {
  const commands = new Map<string, Command>();
  const notifications: { message: string; type: string }[] = [];
  let stale = false;
  const pi = {
    events: new EventEmitter(),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui",
    get hasUI() {
      if (stale) throw new Error("stale context access: hasUI");
      return true;
    },
    ui: {
      notify: (message: string, type: string) => { notifications.push({ message, type }); },
    },
  } as unknown as ExtensionCommandContext;
  settings(pi);
  contributeSettings(pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => {
      stale = true;
      throw new Error("This extension ctx is stale after session replacement or reload.");
    },
  }]);
  await commands.get("gr")!.handler("qol.history", ctx);
  assert.deepEqual(notifications, []);
});

test("reload failures keep the original error after the command context is invalidated", async () => {
  const commands = new Map<string, Command>();
  let stale = false;
  const pi = {
    events: new EventEmitter(),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui",
    get hasUI() {
      if (stale) throw new Error("stale context access: hasUI");
      return true;
    },
    ui: {
      notify() { assert.fail("a stale context must not be used to report the failure"); },
    },
  } as unknown as ExtensionCommandContext;
  settings(pi);
  contributeSettings(pi, [{
    id: "qol.history", label: "persistent history on",
    open: async () => { assert.fail("direct run must not open the menu"); },
    run: async () => {
      stale = true;
      throw new Error("reload failed");
    },
  }]);
  await assert.rejects(commands.get("gr")!.handler("qol.history", ctx), /reload failed/);
});
