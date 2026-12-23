import assert from "node:assert/strict";
import fs from "node:fs";
import promises from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { atomicWriteFile, atomicWriteFileSync, processIdentity, processState } from "../fs.ts";

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

const tmp = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "fs-test-"));
  roots.push(root);
  return root;
};

const codedError = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`simulated ${code}`), { code });

test("async directory sync rethrows open errors other than unsupported fsync codes", async (t) => {
  const root = await tmp();
  const originalOpen = promises.open;
  const openMock = t.mock.method(promises, "open");
  openMock.mock.mockImplementation((async (path: Parameters<typeof promises.open>[0], ...args: any[]) => {
    if (String(path) === root) throw codedError("EIO");
    return (originalOpen as (...callArgs: any[]) => Promise<unknown>)(path, ...args);
  }) as unknown as typeof promises.open);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(atomicWriteFile(join(root, "out.json"), "data"), (error: unknown) => {
    assert.equal((error as NodeJS.ErrnoException).code, "EIO");
    return true;
  });
});

test("sync directory sync rethrows open errors other than unsupported fsync codes", async (t) => {
  const root = await tmp();
  const originalOpenSync = fs.openSync;
  const openSyncMock = t.mock.method(fs, "openSync");
  openSyncMock.mock.mockImplementation((path: fs.PathLike, ...args: any[]) => {
    if (String(path) === root) throw codedError("EMFILE");
    return (originalOpenSync as (...callArgs: any[]) => number)(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.throws(() => atomicWriteFileSync(join(root, "out.json"), "data"), (error: unknown) => {
    assert.equal((error as NodeJS.ErrnoException).code, "EMFILE");
    return true;
  });
});

test("processState marks a live PID without start ticks as unverifiable", () => {
  const parts = processIdentity().split(":");
  const unknownStart = `${parts[0]}:${parts[1]}:${parts[2]}:-`;
  assert.equal(processState(process.pid, unknownStart), "unverifiable");
});
