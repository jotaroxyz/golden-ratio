import { createHash } from "node:crypto";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isolateAgentDir } from "./isolate.ts";
import { SidebarProjects, type SidebarProject } from "../piutify/projects.ts";

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const rows = (projects: SidebarProject[]) => projects.flatMap((project) => project.sessions);

export function context(cwd: string, id = "current", options: { name?: string; file?: string; directory?: string } = {}): ExtensionContext {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => id, getSessionName: () => options.name,
      getSessionFile: () => options.file, getSessionDir: () => options.directory ?? "",
    },
  } as unknown as ExtensionContext;
}

export async function fixture(t: TestContext, prefix = "piutify-projects-") {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { root: agent, restore } = await isolateAgentDir(prefix);
  const root = join(agent, "golden-ratio", "piutify");
  const stores: SidebarProjects[] = [];
  t.after(async () => {
    try { await Promise.all(stores.map((store) => store.close().catch(() => {}))); }
    finally { await restore(); }
  });
  return {
    agent, root,
    create(path?: string) {
      const store = new SidebarProjects(path);
      stores.push(store);
      return store;
    },
  };
}

export async function json(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function transcript(directory: string, name: string, cwd: string, updatedAt: number, tail = "\n{broken transcript") {
  const file = join(directory, name);
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify({ type: "session", version: 3, id: name, cwd, timestamp: "2026-01-01T00:00:00.000Z" }) + tail);
  await utimes(file, updatedAt / 1000, updatedAt / 1000);
  return file;
}
