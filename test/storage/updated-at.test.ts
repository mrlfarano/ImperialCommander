import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { TaskSchema } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { createTaskTagStore, saveTaskStore } from "../../src/storage/task-store.js";

const T0 = new Date("2026-12-09T10:00:00.000Z");
const T1 = new Date("2026-12-09T11:00:00.000Z");

describe("task updatedAt", () => {
  let storePath: string;

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "imperial-updated-at-"));
    storePath = join(root, "tasks.json");
  });

  function repoAt(now: Date): FileTaskRepository {
    return new FileTaskRepository({ storePath, currentTag: "master", now });
  }

  it("stamps updatedAt on create", async () => {
    const created = await repoAt(T0).create(task(1));

    expect(created.updatedAt).toBe(T0.toISOString());
    expect((await repoAt(T0).findById(1))?.updatedAt).toBe(T0.toISOString());
  });

  it("keeps an explicit updatedAt on create", async () => {
    const created = await repoAt(T1).create({ ...task(1), updatedAt: T0.toISOString() });

    expect(created.updatedAt).toBe(T0.toISOString());
  });

  it("advances updatedAt on update", async () => {
    await repoAt(T0).create(task(1));
    const updated = await repoAt(T1).update(1, { title: "Changed" });

    expect(updated.updatedAt).toBe(T1.toISOString());
  });

  it("lets a patch set updatedAt explicitly, e.g. when applying a remote edit", async () => {
    await repoAt(T1).create(task(1));
    const remote = "2026-12-09T10:30:00.000Z";
    const updated = await repoAt(T1).update(1, { title: "From remote", updatedAt: remote });

    expect(updated.updatedAt).toBe(remote);
  });

  it("leaves updatedAt alone for touch:false bookkeeping writes", async () => {
    await repoAt(T0).create(task(1));
    const updated = await repoAt(T1).update(1, { metadata: { note: "x" } }, { touch: false });

    expect(updated.updatedAt).toBe(T0.toISOString());
  });

  it("loads legacy tasks without updatedAt and does not invent one for touch:false writes", async () => {
    // A store written before this field existed.
    await saveTaskStore({ master: createTaskTagStore([task(1)]) }, { storePath });

    const legacy = await repoAt(T0).findById(1);
    expect(legacy?.updatedAt).toBeUndefined();

    const bookkept = await repoAt(T1).update(1, { metadata: { a: 1 } }, { touch: false });
    expect(bookkept.updatedAt).toBeUndefined();

    const edited = await repoAt(T1).update(1, { title: "Edited" });
    expect(edited.updatedAt).toBe(T1.toISOString());
  });

  it("does not change updatedAt when a task is moved between tags", async () => {
    await repoAt(T0).create(task(1));
    await repoAt(T1).move(1, { tag: "feature" });

    expect((await repoAt(T1).findById(1, { tag: "feature" }))?.updatedAt).toBe(T0.toISOString());
  });

  it("rejects a malformed updatedAt", () => {
    expect(() => TaskSchema.parse({ ...task(1), updatedAt: "yesterday" })).toThrow();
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
