import assert from "node:assert/strict";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { projectIdentity, projectKey, projectLabel } from "../paths.ts";
import { tempTracker } from "./support.ts";

const tmp = tempTracker("paths-test-");

test("Windows display labels preserve original casing while keys case-fold", () => {
  assert.deepEqual(projectIdentity("D:\\work\\AlphaApp"), {
    key: "d:/work/alphaapp",
    label: "AlphaApp",
  });
  assert.equal(projectLabel("D:\\Work\\My Project"), "My Project");
  assert.equal(projectKey("D:\\work\\AlphaApp"), "d:/work/alphaapp");
});

test("extra leading slashes fall back to POSIX normalization when Windows parsing fails", () => {
  assert.deepEqual(projectIdentity("//tmp"), { key: "/tmp", label: "tmp" });
  assert.deepEqual(projectIdentity("///tmp/project"), { key: "/tmp/project", label: "project" });
  assert.deepEqual(projectIdentity("//server/share/Alpha"), {
    key: "//server/share/alpha",
    label: "Alpha",
  });
});

test("project identity stays lexical as symlink targets appear and disappear", async () => {
  const root = await tmp();
  const target = join(root, "target");
  const link = join(root, "linked-project");
  await mkdir(target);
  await symlink(target, link);

  const expected = { key: link, label: "linked-project" };
  assert.deepEqual(projectIdentity(link), expected);

  await rm(target, { recursive: true, force: true });
  assert.deepEqual(projectIdentity(link), expected);
});
