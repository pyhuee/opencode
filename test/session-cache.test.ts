import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { InferenceRunRequest } from "@windline/sdk";
import { withSession } from "../src/session.js";
import { SessionCache, type SessionRecord } from "../src/session-cache.js";

const TTL_MS = 24 * 60 * 60 * 1000;

describe("OpenCode session cache pruning", () => {
  it("expires records and removes their stale native data", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const cache = new SessionCache(dataDir, 1);
      const key = digest("expired-session");
      const { dbPath, recordPath, nativeRoot } = await createStaleRecord(cache, key);

      expect(await cache.get(key)).toBeUndefined();
      await cache.prune();

      expect(await exists(recordPath)).toBe(false);
      expect(await exists(nativeRoot)).toBe(false);
      expect(await exists(dbPath)).toBe(false);
    });
  });

  it("throttles full sweeps per cache root while keeping TTL reads current", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const cache = new SessionCache(dataDir, 1);
      await cache.prune();

      const key = digest("expired-after-sweep");
      const { recordPath } = await createStaleRecord(cache, key);
      await new SessionCache(dataDir, 1).prune();

      expect(await exists(recordPath)).toBe(true);
      expect(await cache.get(key)).toBeUndefined();
    });
  });

  it("skips expired data protected by an active lock, even when its mtime is stale", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const cache = new SessionCache(dataDir, 1);
      const key = digest("locked-session");
      const { dbPath, recordPath, nativeRoot, staleTime } = await createStaleRecord(cache, key);
      const lockPath = join(cache.sessionsDir, "locks", `${key}.lock`);
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, createdAt: staleTime.getTime() }));
      await utimes(lockPath, staleTime, staleTime);

      await cache.prune();

      expect(await exists(recordPath)).toBe(true);
      expect(await exists(nativeRoot)).toBe(true);
      expect(await exists(dbPath)).toBe(true);
    });
  });

  it("removes a one-shot native hash directory after the run", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const req: InferenceRunRequest = {
        model: "test-provider/test-model",
        messages: [{ id: "input", role: "user", parts: [{ type: "text", text: "offline one-shot" }] }],
      };

      await withSession({ dataDir, req, opts: {}, authKey: "offline-test-auth", config: {} }, async () => undefined);

      expect(await readdir(join(dataDir, "sessions", "native"))).toEqual([]);
    });
  });
});

async function createStaleRecord(cache: SessionCache, key: string) {
  const dbPath = await cache.allocateDbPath(key);
  await writeFile(dbPath, "offline native database");
  const staleTime = new Date(Date.now() - TTL_MS - 60_000);
  const record: SessionRecord = {
    dbPath,
    nativeId: "native-session",
    compatibility: "compatibility",
    model: "test-provider/test-model",
    systemPromptHash: "system",
    toolsHash: "tools",
    seen: [],
    served: [],
    compactions: [],
    updatedAt: staleTime.getTime(),
  };
  await cache.set(key, record);
  const recordPath = join(cache.sessionsDir, "records", `${key}.json`);
  const nativeRoot = join(cache.sessionsDir, "native", key);
  await utimes(dbPath, staleTime, staleTime);
  await utimes(dirname(dbPath), staleTime, staleTime);
  await utimes(nativeRoot, staleTime, staleTime);
  await utimes(recordPath, staleTime, staleTime);
  return { dbPath, recordPath, nativeRoot, staleTime };
}

async function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-cache-test-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
