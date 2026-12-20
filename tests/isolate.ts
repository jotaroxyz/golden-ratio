import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IsolatedAgentDir {
  readonly root: string;
  readonly restore: () => Promise<void>;
}

/** Point PI_CODING_AGENT_DIR at a fresh temporary directory until restore() runs. */
export async function isolateAgentDir(prefix: string): Promise<IsolatedAgentDir> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  return {
    root,
    restore: async () => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function isolateAgentDirSync(prefix: string): { root: string; restore: () => void } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  return {
    root,
    restore: () => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Run with PI_CODING_AGENT_DIR isolated to a fresh directory that is removed afterwards. */
export async function isolated(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const { root, restore } = await isolateAgentDir(prefix);
  try { await run(root); } finally { await restore(); }
}
