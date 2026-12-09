import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { createTaskTagStore, loadTaskStore, saveTaskStore } from "../../src/storage/task-store.js";
import { createSyncAdapter } from "../../src/sync/adapters.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { getSyncId } from "../../src/sync/identity.js";
import { legacyToTracker } from "../../src/sync/legacy-shim.js";
import {
  type SyncState,
  cursorKey,
  emptySyncState,
  migrateLegacyMappings,
} from "../../src/sync/state.js";
import { FakeTracker } from "../support/fake-tracker.js";

const SELECTOR = { label: "ic-master" };
// The fake tracker's clock starts at 09:00 and ticks per write. Local edits made "at 08:00" are
// older than any remote edit; local edits made "at 12:00" are newer.
const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");
const LOCAL_NEW = new Date("2026-12-09T12:00:00.000Z");

interface Harness {
  storePath: string;
  fake: FakeTracker;
  state: () => SyncState;
  setState: (state: SyncState) => void;
  repo: (now?: Date) => FileTaskRepository;
  run: (overrides?: Partial<SyncEngineOptions>) => ReturnType<typeof runSyncEngine>;
  tasks: (tag?: string) => Promise<Task[]>;
  persisted: SyncState[];
}

async function harness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "imperial-engine-"));
  const storePath = join(dir, "tasks.json");
  const fake = new FakeTracker({ startAt: "2026-12-09T09:00:00.000Z" });
  let state = emptySyncState();
  let seq = 0;
  const persisted: SyncState[] = [];
  const repo = (now = LOCAL_OLD) =>
    new FileTaskRepository({ storePath, currentTag: "master", now });

  return {
    storePath,
    fake,
    persisted,
    state: () => state,
    setState: (next) => {
      state = next;
    },
    repo,
    tasks: (tag = "master") => repo().findAll({ tag }),
    run: async (overrides = {}) => {
      const result = await runSyncEngine({
        target: "fake",
        tag: "master",
        selector: SELECTOR,
        adapter: fake,
        repository: repo(),
        state,
        persist: async (next) => {
          persisted.push(next);
          state = next;
        },
        now: () => "2026-12-09T13:00:00.000Z",
        generateSyncId: () => `sid-${++seq}`,
        ...overrides,
      });
      if (!(overrides.dryRun ?? false)) state = result.state;
      return result;
    },
  };
}

function task(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    description: `Description ${id}`,
    details: "Details",
    testStrategy: "Tests",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
    ...overrides,
  };
}

const actions = (plan: Array<{ action: string }>) => plan.map((item) => item.action);

describe("sync engine", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await harness();
    await h.repo().create(task(1));
    await h.repo().create(task(2, { dependencies: [1] }));
  });

  describe("first push", () => {
    it("creates every task, binds it, and writes blockers in a second pass", async () => {
      const result = await h.run();

      expect(result.errors).toBe(0);
      expect(h.fake.all()).toHaveLength(2);
      const tasks = await h.tasks();
      const [sid1, sid2] = tasks.map((t) => getSyncId(t));
      expect(sid1).toBe("sid-1");
      const issue2 = h.fake.all().find((i) => i.syncId === sid2);
      expect(issue2?.blockedBy).toEqual([sid1]);
      expect(h.state().bindings.map((b) => [b.taskId, b.state])).toEqual([
        ["1", "active"],
        ["2", "active"],
      ]);
      expect(actions(result.plan)).toEqual(["create", "create", "relations"]);
    });

    it("is quiet on the next run: our own writes are not echoed back", async () => {
      await h.run();
      const updatesBefore = h.fake.count("update");

      const second = await h.run();

      expect(second.plan).toEqual([]);
      expect(h.fake.count("update")).toBe(updatesBefore);
      expect(h.fake.count("create")).toBe(2);
    });

    it("assigning sync ids does not count as a local edit", async () => {
      const before = await h.tasks();
      await h.run();
      const after = await h.tasks();

      expect(after.map((t) => t.updatedAt)).toEqual(before.map((t) => t.updatedAt));
    });
  });

  describe("one-sided changes", () => {
    beforeEach(async () => {
      await h.run();
    });

    it("pushes a local edit", async () => {
      await h.repo(LOCAL_NEW).update(1, { title: "Renamed locally", status: "in-progress" });

      const result = await h.run();

      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      expect(issue?.title).toBe("Renamed locally");
      expect(issue?.status).toBe("in-progress");
      expect(actions(result.plan)).toEqual(["push"]);
      expect((await h.run()).plan).toEqual([]);
    });

    it("pulls a remote edit and stamps the task with the remote edit time", async () => {
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      const edited = h.fake.remoteEdit(issue?.externalId as string, {
        status: "review",
        description: "Edited in the tracker",
      });

      const result = await h.run();

      const local = (await h.tasks()).find((t) => t.id === 1);
      expect(local?.status).toBe("review");
      expect(local?.description).toBe("Edited in the tracker");
      expect(local?.updatedAt).toBe(edited.updatedAt);
      expect(actions(result.plan)).toEqual(["pull"]);
      expect((await h.run()).plan).toEqual([]);
    });

    it("pushes a dependency change and pulls nothing back", async () => {
      await h.repo(LOCAL_NEW).update(2, { dependencies: [] });

      const result = await h.run();

      expect(h.fake.all().find((i) => i.syncId === "sid-2")?.blockedBy).toEqual([]);
      expect(actions(result.plan)).toEqual(["relations"]);
      expect((await h.run()).plan).toEqual([]);

      await h.repo(LOCAL_NEW).update(2, { dependencies: [1] });
      await h.run();
      expect(h.fake.all().find((i) => i.syncId === "sid-2")?.blockedBy).toEqual(["sid-1"]);
    });

    it("reports a remote edit to dependencies as a suggestion and keeps the local graph", async () => {
      const issue2 = h.fake.all().find((i) => i.syncId === "sid-2");
      h.fake.remoteEdit(issue2?.externalId as string, { blockedBy: [] });

      const result = await h.run();

      expect((await h.tasks()).find((t) => t.id === 2)?.dependencies).toEqual([1]);
      expect(result.plan).toContainEqual(
        expect.objectContaining({ action: "suggestion", taskId: "2", fields: ["blockedBy"] }),
      );
    });
  });

  describe("both sides changed", () => {
    beforeEach(async () => {
      await h.run();
    });

    const issue1 = () => h.fake.all().find((i) => i.syncId === "sid-1") as { externalId: string };

    it("newest edit wins: local edited after the tracker", async () => {
      h.fake.remoteEdit(issue1().externalId, { title: "Remote title" });
      await h.repo(LOCAL_NEW).update(1, { title: "Local title" });

      await h.run();

      expect(h.fake.get(issue1().externalId)?.title).toBe("Local title");
      expect((await h.tasks()).find((t) => t.id === 1)?.title).toBe("Local title");
    });

    it("newest edit wins: tracker edited after local", async () => {
      await h.repo(LOCAL_OLD).update(1, { title: "Local title" });
      h.fake.remoteEdit(issue1().externalId, { title: "Remote title" });

      await h.run();

      expect((await h.tasks()).find((t) => t.id === 1)?.title).toBe("Remote title");
    });

    it("priority is owned by the tracker", async () => {
      await h.repo(LOCAL_NEW).update(1, { priority: "high" });
      h.fake.remoteEdit(issue1().externalId, { priority: "low" });

      await h.run();

      expect((await h.tasks()).find((t) => t.id === 1)?.priority).toBe("low");
      expect(h.fake.get(issue1().externalId)?.priority).toBe("low");
    });

    it("records a conflict when the local edit time is unknown, and writes neither side", async () => {
      // A hand edit to tasks.json leaves no updatedAt.
      const { store } = await loadTaskStore({ storePath: h.storePath });
      const tasks = store.master.tasks.map((t) =>
        t.id === 1 ? { ...t, title: "Hand edit", updatedAt: undefined } : t,
      );
      await saveTaskStore(
        { ...store, master: { ...store.master, tasks } },
        { storePath: h.storePath },
      );
      h.fake.remoteEdit(issue1().externalId, { title: "Remote title" });

      const result = await h.run();

      expect(result.plan).toContainEqual(
        expect.objectContaining({ action: "conflict", taskId: "1", fields: ["title"] }),
      );
      expect(h.fake.get(issue1().externalId)?.title).toBe("Remote title");
      expect((await h.tasks()).find((t) => t.id === 1)?.title).toBe("Hand edit");
      expect(h.state().bindings.find((b) => b.taskId === "1")?.conflicts?.[0]?.field).toBe("title");
    });
  });

  describe("crash safety: never a duplicate issue", () => {
    it("adopts an issue whose create timed out after it succeeded", async () => {
      h.fake.failNext("create", "after");

      const result = await h.run();

      expect(result.errors).toBe(0);
      expect(h.fake.all()).toHaveLength(2);
      expect(actions(result.plan)).toContain("adopt");
      expect(h.state().bindings.every((b) => b.state === "active")).toBe(true);
    });

    it("recovers from a process crash between the remote create and saving its id", async () => {
      // Stop the run right after the create succeeded but before its id was saved.
      let calls = 0;
      let snapshot: SyncState | undefined;
      await h
        .run({
          persist: async (next) => {
            calls += 1;
            if (calls === 1) {
              snapshot = next; // the pending-create intent reached disk
              return;
            }
            throw new Error("process killed");
          },
        })
        .catch(() => undefined); // the "crash" surfaces from the final save
      expect(snapshot?.bindings[0]).toMatchObject({ taskId: "1", state: "pending-create" });

      h.setState(snapshot as SyncState);
      const recovery = await h.run();

      expect(h.fake.all().filter((i) => i.syncId === "sid-1")).toHaveLength(1);
      expect(actions(recovery.plan)).toContain("adopt");
      expect(h.state().bindings.find((b) => b.taskId === "1")?.state).toBe("active");
    });

    it("leaves a pending create for the next run when the create really failed", async () => {
      h.fake.failNext("create", "before");

      const first = await h.run();

      expect(first.errors).toBe(1);
      expect(h.state().bindings.find((b) => b.taskId === "1")?.state).toBe("pending-create");
      expect(h.state().cursors[cursorKey("fake", "master")]).toBeUndefined();

      const second = await h.run();
      expect(second.errors).toBe(0);
      expect(h.fake.all()).toHaveLength(2);
    });
  });

  describe("deletions", () => {
    beforeEach(async () => {
      // The repository refuses to delete or move a task another task depends on.
      await h.repo().update(2, { dependencies: [] });
      await h.run();
    });

    it("closes the issue and tombstones the binding when a task is deleted locally", async () => {
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      await h.repo().delete(1);

      const result = await h.run();

      expect(h.fake.get(issue?.externalId as string)?.status).toBe("cancelled");
      expect(h.state().bindings.find((b) => b.taskId === "1")?.state).toBe("tombstoned");
      expect(actions(result.plan)).toEqual(expect.arrayContaining(["close", "tombstone"]));
      expect((await h.run()).plan).toEqual([]);
    });

    it("does not close the issue of a task that moved to another tag", async () => {
      await h.repo().move(1, { tag: "feature" });

      const result = await h.run();

      expect(actions(result.plan)).toContain("moved");
      expect(h.fake.count("close")).toBe(0);
    });

    it("cancels the task and tombstones when the issue is archived in the tracker", async () => {
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      h.fake.archive(issue?.externalId as string);

      const result = await h.run();

      expect((await h.tasks()).find((t) => t.id === 1)?.status).toBe("cancelled");
      expect(h.state().bindings.find((b) => b.taskId === "1")?.state).toBe("tombstoned");
      expect(actions(result.plan)).toContain("tombstone");
    });

    it("can detach instead of cancelling", async () => {
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      h.fake.archive(issue?.externalId as string);

      await h.run({ onRemoteDelete: "detach" });

      expect((await h.tasks()).find((t) => t.id === 1)?.status).toBe("pending");
    });

    it("tombstones when the issue was hard-deleted and an update hits not-found", async () => {
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      h.fake.purge(issue?.externalId as string);
      await h.repo(LOCAL_NEW).update(1, { title: "Edited" });

      const result = await h.run();

      expect(result.errors).toBe(0);
      expect(h.state().bindings.find((b) => b.taskId === "1")?.state).toBe("tombstoned");
    });
  });

  describe("remote-only issues", () => {
    beforeEach(async () => {
      await h.run();
    });

    it("imports a new tracker issue as the next task in the tag", async () => {
      h.fake.seedRemote(SELECTOR, {
        title: "Filed by a PM",
        description: "From the board",
        status: "in-progress",
        priority: "high",
        blockedBy: ["sid-1"],
      });

      const result = await h.run();

      const imported = (await h.tasks()).find((t) => t.title === "Filed by a PM");
      expect(imported).toMatchObject({
        id: 3,
        status: "in-progress",
        priority: "high",
        dependencies: [1],
      });
      expect(actions(result.plan)).toEqual(["import"]);
      expect((await h.run()).plan).toEqual([]);
    });

    it("does not import when importRemote is off", async () => {
      h.fake.seedRemote(SELECTOR, {
        title: "Filed by a PM",
        description: "",
        status: "pending",
        priority: null,
        blockedBy: [],
      });

      await h.run({ importRemote: false });

      expect(await h.tasks()).toHaveLength(2);
    });

    it("re-binds by marker instead of importing a copy when state was lost", async () => {
      h.setState(emptySyncState());

      const result = await h.run();

      expect(await h.tasks()).toHaveLength(2);
      expect(h.fake.all()).toHaveLength(2);
      expect(actions(result.plan)).toEqual(expect.arrayContaining(["adopt", "adopt"]));
      expect(actions(result.plan)).not.toContain("import");
    });
  });

  describe("modes", () => {
    it("dry run writes nothing anywhere and reports the plan", async () => {
      const before = await h.tasks();

      const result = await h.run({ dryRun: true });

      expect(result.dryRun).toBe(true);
      expect(actions(result.plan)).toEqual(["create", "create"]);
      expect(h.fake.count("create")).toBe(0);
      expect(h.persisted).toEqual([]);
      expect(await h.tasks()).toEqual(before);
    });

    it("push-only never applies remote edits", async () => {
      await h.run();
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      h.fake.remoteEdit(issue?.externalId as string, { title: "Remote" });

      await h.run({ direction: "push" });

      expect((await h.tasks()).find((t) => t.id === 1)?.title).toBe("Task 1");
    });

    it("pull-only never creates issues", async () => {
      await h.run({ direction: "pull" });

      expect(h.fake.count("create")).toBe(0);
    });

    it("advances the cursor after a clean run", async () => {
      await h.run();
      await h.run();

      expect(h.state().cursors[cursorKey("fake", "master")]?.since).toBeTruthy();
    });

    it("lets ImpCom win once for a binding migrated from v1", async () => {
      await h.run();
      const issue = h.fake.all().find((i) => i.syncId === "sid-1");
      h.fake.remoteEdit(issue?.externalId as string, { title: "Drifted remotely" });
      const migrated = migrateLegacyMappings([
        {
          provider: "local",
          taskId: "1",
          externalId: issue?.externalId as string,
          lastSyncedAt: "x",
        },
      ]);
      h.setState({
        ...migrated,
        bindings: migrated.bindings.map((b) => ({ ...b, target: "fake" })),
      });

      await h.run({ importRemote: false });

      expect(h.fake.get(issue?.externalId as string)?.title).toBe("Task 1");
    });

    it("works with a push-only legacy adapter without losing local edits", async () => {
      const legacy = legacyToTracker(createSyncAdapter("local", { dryRun: false }));
      await h.run({ adapter: legacy });
      const baseBefore = h.state().bindings.find((b) => b.taskId === "1")?.base;
      await h.repo(LOCAL_NEW).update(1, { title: "Edited" });

      const result = await h.run({ adapter: legacy });

      expect(result.errors).toBe(0);
      expect(h.state().bindings.find((b) => b.taskId === "1")?.base?.title).toBe(baseBefore?.title);
    });
  });

  it("keeps tags apart", async () => {
    await saveTaskStore(
      {
        ...(await loadTaskStore({ storePath: h.storePath })).store,
        feature: createTaskTagStore([task(1, { title: "Feature task" })]),
      },
      { storePath: h.storePath },
    );

    await h.run();
    await h.run({ tag: "feature", selector: { label: "ic-feature" } });

    expect(h.fake.all()).toHaveLength(3);
    expect(
      h
        .state()
        .bindings.map((b) => `${b.tag}/${b.taskId}`)
        .sort(),
    ).toEqual(["feature/1", "master/1", "master/2"]);
  });
});
