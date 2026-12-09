import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { SYNC_ID_KEY } from "../../src/sync/identity.js";
import { JiraAdapter } from "../../src/sync/jira/adapter.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import { jiraMarkerLabel } from "../../src/sync/jira/mapping.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { parseTrackerTargets } from "../../src/sync/targets.js";
import { RemoteRejectedError } from "../../src/sync/tracker.js";
import { FakeJira } from "../support/fake-jira.js";

// Jira Cloud's /search/jql has no read-after-write consistency: a search right after a write can
// return the issue as it was, or miss a new issue. Reads by key are current.
// https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";
const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");
const LOCAL_NEW = new Date("2026-12-09T12:00:00.000Z");

function setup() {
  const jira = new FakeJira({ pageSize: 50 });
  const sleeps: number[] = [];
  const client = new JiraClient({
    site: jira.site,
    email: "bot@example.com",
    token: "t",
    gateway: "site",
    fetch: jira.fetch,
    scheduler: new RequestScheduler({ clock: { now: () => 0, sleep: async () => undefined } }),
  });
  const { targets } = parseTrackerTargets({
    "jira-main": { provider: "jira", site: jira.site, project: "ICM" },
  });
  const adapter = new JiraAdapter({
    client,
    target: targets[0] as NonNullable<(typeof targets)[0]>,
    clock: {
      now: () => Date.now(),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  return { jira, adapter, sleeps };
}

async function harness() {
  const { jira, adapter, sleeps } = setup();
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-jira-lag-")), "tasks.json");
  const repo = (now = LOCAL_OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "jira-main",
      tag: "master",
      selector: { label: "ic-master" },
      adapter,
      repository: repo(),
      state,
      importRemote: false,
      persist: async (next) => {
        state = next;
      },
      ...overrides,
    });
    state = result.state;
    return result;
  };
  const task = async (id: number) =>
    (await repo().findAll({ tag: "master" })).find((t) => t.id === id) as Task;
  return {
    jira,
    adapter,
    sleeps,
    repo,
    run,
    task,
    state: () => state,
    setState: (next: SyncState) => {
      state = next;
    },
  };
}

const actions = (plan: { action: string }[]) => plan.map((item) => item.action);
const markerIssues = (jira: FakeJira, syncId: string) =>
  jira.all().filter((issue) => issue.fields.labels?.includes(jiraMarkerLabel(syncId)));

describe("Jira search lag", () => {
  it("does not undo a push when the next pull returns the issue as it was before", async () => {
    const h = await harness();
    await h.repo().create(localTask(1));
    await h.run();

    h.jira.freezeIndex(); // the index will not see the push below
    await h.repo(LOCAL_NEW).update(1, { title: "Renamed in ImpCom" });
    const push = await h.run();
    expect(actions(push.plan)).toEqual(["push"]);
    expect(h.jira.get("ICM-1")?.fields.summary).toBe("Renamed in ImpCom");

    const stale = await h.run();
    expect(stale.plan).toEqual([]);
    expect((await h.task(1)).title).toBe("Renamed in ImpCom");

    h.jira.thawIndex();
    expect((await h.run()).plan).toEqual([]);
  });

  it("still pulls a real edit made after the push", async () => {
    const h = await harness();
    await h.repo().create(localTask(1));
    await h.run();
    await h.repo(LOCAL_NEW).update(1, { title: "Renamed in ImpCom" });
    await h.run();

    h.jira.edit("ICM-1", { summary: "Renamed in Jira" });
    const pulled = await h.run();

    expect(actions(pulled.plan)).toEqual(["pull"]);
    expect((await h.task(1)).title).toBe("Renamed in Jira");
  });

  it("waits for the index after a crash, so recovery adopts the issue instead of duplicating it", async () => {
    const h = await harness();
    await h.repo().create(localTask(1, { metadata: { [SYNC_ID_KEY]: SYNC_ID } }));
    // The index will not see the new issue for three searches: the crashed run's pull, then the
    // restarted run's pull and its first marker search.
    h.jira.freezeIndex(3);
    let snapshot: SyncState | undefined;
    let calls = 0;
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
      .catch(() => undefined);
    expect(snapshot?.bindings[0]).toMatchObject({ state: "pending-create" });
    expect(markerIssues(h.jira, SYNC_ID)).toHaveLength(1);

    h.setState(snapshot as SyncState);
    const searchesBefore = h.jira.searches().length;
    const recovery = await h.run();

    expect(h.jira.searches().length - searchesBefore).toBe(3);
    expect(h.sleeps).toEqual([1_000]);
    expect(actions(recovery.plan)).toContain("adopt");
    expect(markerIssues(h.jira, SYNC_ID)).toHaveLength(1);
    expect(h.state().bindings[0]).toMatchObject({ state: "active", externalKey: "ICM-1" });
  });

  it("does not search for a create Jira refused", async () => {
    const h = await harness();
    await h.repo().create(localTask(1, { metadata: { [SYNC_ID_KEY]: SYNC_ID } }));
    h.jira.failNextCreate("reject");

    const result = await h.run();

    expect(result.errors).toBe(1);
    expect(h.jira.searches().filter((jql) => jql.includes(jiraMarkerLabel(SYNC_ID)))).toEqual([]);
    expect(h.sleeps).toEqual([]);
    expect(h.state().bindings[0]).toMatchObject({ state: "pending-create" });
  });
});

describe("JiraAdapter.findByMarker", () => {
  const scope = { provider: "jira" as const, selector: { label: "ic-master" }, data: {} };
  const recent = () => new Date(Date.now() - 5_000).toISOString();

  it("keeps looking while a create is recent", async () => {
    const { jira, adapter, sleeps } = setup();
    jira.freezeIndex(2);
    jira.put({ key: "ICM-9", summary: "x", labels: [jiraMarkerLabel(SYNC_ID)] });

    const found = await adapter.findByMarker(scope, SYNC_ID, { createdAfter: recent() });

    expect(found?.externalKey).toBe("ICM-9");
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("gives up after the last wait", async () => {
    const { adapter, sleeps } = setup();
    expect(await adapter.findByMarker(scope, SYNC_ID, { createdAfter: recent() })).toBeUndefined();
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("searches once when the create is old or unknown", async () => {
    const { adapter, sleeps } = setup();
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    expect(await adapter.findByMarker(scope, SYNC_ID, { createdAfter: old })).toBeUndefined();
    expect(await adapter.findByMarker(scope, SYNC_ID)).toBeUndefined();
    expect(sleeps).toEqual([]);
  });

  it("orders versions by time, whatever the offset", () => {
    const { adapter } = setup();
    expect(
      adapter.isStaleVersion("2026-12-09T10:00:00.000+0000", "2026-12-09T10:00:01.000+0000"),
    ).toBe(true);
    expect(
      adapter.isStaleVersion("2026-12-09T11:00:00.000+0100", "2026-12-09T10:00:00.000+0000"),
    ).toBe(false);
    expect(
      adapter.isStaleVersion("2026-12-09T10:00:02.000+0000", "2026-12-09T10:00:01.000+0000"),
    ).toBe(false);
    expect(adapter.isStaleVersion("garbage", "2026-12-09T10:00:01.000+0000")).toBe(false);
  });

  it("turns a 4xx create into RemoteRejectedError", async () => {
    const { jira, adapter } = setup();
    jira.failNextCreate("reject");
    const resolved = await adapter.resolveScope({ label: "ic-master" });
    await expect(
      adapter.create(resolved, {
        syncId: SYNC_ID,
        title: "x",
        description: "",
        status: "pending",
        priority: "medium",
        blockedBy: [],
      }),
    ).rejects.toBeInstanceOf(RemoteRejectedError);
  });
});

function localTask(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "Description",
    details: "",
    testStrategy: "",
    status: "pending",
    priority: "medium",
    dependencies: [],
    subtasks: [],
    ...overrides,
  };
}
