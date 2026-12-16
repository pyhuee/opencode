import { afterEach, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateRoot } from "../src/process.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("creates private scratch roots safely when callers race to initialize the directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-process-test-"));
  roots.push(root);
  const dataDir = join(root, "plugin-data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const privateRoots: string[] = [];
  try {
    privateRoots.push(...await Promise.all(Array.from({ length: 12 }, () => createPrivateRoot(dataDir))));
    expect(privateRoots).toHaveLength(12);
    expect(new Set(privateRoots).size).toBe(12);
    const scratch = await stat(join(dataDir, "scratch"));
    expect(scratch.isDirectory()).toBe(true);
    expect(scratch.mode & 0o777).toBe(0o700);
  } finally {
    await Promise.all(privateRoots.map((privateRoot) => rm(privateRoot, { recursive: true, force: true })));
  }
});
