import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { SYNC_ID_KEY, assignSyncId, ensureSyncId, getSyncId } from "../../src/sync/identity.js";

const T0 = new Date("2026-12-09T10:00:00.000Z");
const T1 = new Date("2026-12-09T11:00:00.000Z");

describe("sync identity", () => {
  it("reads an existing sync id and ignores junk values", () => {
    expect(getSyncId(task(1))).toBeUndefined();
    expect(getSyncId({ ...task(1), metadata: { [SYNC_ID_KEY]: "abc" } })).toBe("abc");
    expect(getSyncId({ ...task(1), metadata: { [SYNC_ID_KEY]: "" } })).toBeUndefined();
    expect(getSyncId({ ...task(1), metadata: { [SYNC_ID_KEY]: 42 } })).toBeUndefined();
  });

  it("ensureSyncId is pure and keeps other metadata", () => {
    const input = { ...task(1), metadata: { taskMaster: { x: 1 } } };
    const result = ensureSyncId(input, () => "new-id");

    expect(result).toEqual({
      syncId: "new-id",
      metadata: { taskMaster: { x: 1 }, [SYNC_ID_KEY]: "new-id" },
    });
    expect(input.metadata).toEqual({ taskMaster: { x: 1 } });
  });

  it("ensureSyncId returns the existing id without proposing a write", () => {
    const result = ensureSyncId({ ...task(1), metadata: { [SYNC_ID_KEY]: "keep" } }, () => "nope");

    expect(result).toEqual({ syncId: "keep" });
  });

  describe("assignSyncId", () => {
    let storePath: string;

    beforeEach(async () => {
      storePath = join(await mkdtemp(join(tmpdir(), "imperial-sync-id-")), "tasks.json");
    });

    const repoAt = (now: Date) => new FileTaskRepository({ storePath, currentTag: "master", now });

    it("persists a generated id without counting as an edit", async () => {
      await repoAt(T0).create(task(1));
      const stored = (await repoAt(T1).findById(1)) as Task;

      const syncId = await assignSyncId(repoAt(T1), stored, {}, () => "uuid-1");

      expect(syncId).toBe("uuid-1");
      const after = await repoAt(T1).findById(1);
      expect(getSyncId(after as Task)).toBe("uuid-1");
      expect(after?.updatedAt).toBe(T0.toISOString());
    });

    it("is idempotent: a second call keeps the same id and writes nothing", async () => {
      await repoAt(T0).create(task(1));
      const first = await assignSyncId(
        repoAt(T0),
        (await repoAt(T0).findById(1)) as Task,
        {},
        () => "uuid-1",
      );
      const second = await assignSyncId(
        repoAt(T1),
        (await repoAt(T1).findById(1)) as Task,
        {},
        () => "uuid-2",
      );

      expect(second).toBe(first);
    });

    it("survives a move to another tag", async () => {
      await repoAt(T0).create(task(1));
      await assignSyncId(repoAt(T0), (await repoAt(T0).findById(1)) as Task, {}, () => "uuid-1");
      await repoAt(T1).move(1, { tag: "feature" });

      const moved = await repoAt(T1).findById(1, { tag: "feature" });
      expect(getSyncId(moved as Task)).toBe("uuid-1");
    });
  });

  function task(id: Task["id"]): Task {
    return {
      id,
      title: `Task ${id}`,
      description: "Description",
      details: "Details",
      testStrategy: "Test strategy",
      status: "pending",
      priority: "medium",
      dependencies: [],
      subtasks: [],
    };
  }
});
