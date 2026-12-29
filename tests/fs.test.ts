import assert from "node:assert/strict";
import fs from "node:fs";
import promises from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { restoreBuiltinMocks, tempTracker } from "./support.ts";
import { atomicWriteFile, atomicWriteFileSync, processIdentity, processState } from "../fs.ts";

const tmp = tempTracker("fs-test-");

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
  restoreBuiltinMocks(t);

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
  restoreBuiltinMocks(t);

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
