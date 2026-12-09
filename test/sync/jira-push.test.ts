import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { RequestScheduler } from "../../src/sync/http/scheduler.js";
import { JiraAdapter, JiraTransitionError } from "../../src/sync/jira/adapter.js";
import { JiraClient } from "../../src/sync/jira/client.js";
import { jiraMarkerLabel } from "../../src/sync/jira/mapping.js";
import {
  createTrackerAdapter,
  hasTrackerAdapter,
  registerTrackerAdapter,
} from "../../src/sync/registry.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import { RemoteNotFoundError, type ResolvedScope } from "../../src/sync/tracker.js";
import { FakeJira, type FakeJiraOptions, type FakeWorkflow } from "../support/fake-jira.js";
import { FakeTracker } from "../support/fake-tracker.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    "jira-main": {
      provider: "jira",
      site: "https://example.atlassian.net",
      project: "ICM",
      tags: { master: { label: "ic-master" } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

function setup(options: FakeJiraOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const jira = new FakeJira(options);
  const client = new JiraClient({
    site: jira.site,
    email: "bot@example.com",
    token: "t",
    gateway: "site",
    fetch: jira.fetch,
    scheduler: new RequestScheduler({ clock: { now: () => 0, sleep: async () => undefined } }),
  });
  const adapter = new JiraAdapter({
    client,
    target: makeTarget(targetOverrides),
    clock: { now: () => Date.now(), sleep: async () => undefined },
  });
  return { jira, adapter };
}

const STRICT_WORKFLOW: FakeWorkflow = {
  statuses: { "To Do": "new", "In Progress": "indeterminate", Done: "done" },
  transitions: [
    { name: "Start", from: ["To Do"], to: "In Progress" },
    { name: "Finish", from: ["In Progress"], to: "Done", requireResolution: true },
    { name: "Reopen", from: ["Done", "In Progress"], to: "To Do" },
  ],
};

runTrackerContract("jira (fake REST API)", async () => {
  const { adapter } = setup({ pageSize: 2 });
  return { adapter, selector: { label: "ic-contract" }, invalidSelector: { project: "NOPE" } };
});

describe("JiraAdapter.create", () => {
  let jira: FakeJira;
  let adapter: JiraAdapter;
  let scope: ResolvedScope;

  beforeEach(async () => {
    ({ jira, adapter } = setup(
      {},
      { defaults: { issueType: "Story" }, priorityMap: { high: "P1" } },
    ));
    jira.put({ key: "ICM-120", summary: "Auth epic" });
    scope = await adapter.resolveScope({ label: "ic-auth", epic: "ICM-120", component: "api" });
  });

  it("sends one create with the marker label, scope placement, ADF and mapped priority", async () => {
    const created = await adapter.create(
      scope,
      draft({
        syncId: SYNC_ID,
        title: "Log in",
        description: "Use **SSO**",
        priority: "high",
      }),
    );

    const post = jira.writes().find((r) => r.method === "POST" && r.path === "/rest/api/3/issue");
    expect(post?.body).toMatchObject({
      fields: {
        project: { key: "ICM" },
        issuetype: { name: "Story" },
        summary: "Log in",
        labels: [jiraMarkerLabel(SYNC_ID), "ic-auth"],
        priority: { name: "P1" },
        parent: { key: "ICM-120" },
        components: [{ name: "api" }],
        description: { type: "doc", version: 1 },
      },
    });
    expect(created).toMatchObject({
      externalKey: "ICM-121",
      title: "Log in",
      description: "Use **SSO**",
      priority: "high",
      status: "pending",
      syncId: SYNC_ID,
    });
    expect(jira.get("ICM-121")?.properties).toEqual({ "impcom.sync": { syncId: SYNC_ID } });
  });

  it("moves a new issue to the draft's status", async () => {
    const created = await adapter.create(scope, draft({ status: "review" }));
    expect(created).toMatchObject({ status: "review", nativeStatus: "In Review" });
  });

  it("takes the project from the epic key, and explains when there is none", async () => {
    const { adapter: noProject, jira: j } = setup({}, { project: undefined });
    j.put({ key: "ICM-7" });
    const fromEpic = await noProject.resolveScope({ epic: "ICM-7" });
    await expect(noProject.create(fromEpic, draft())).resolves.toMatchObject({
      externalKey: "ICM-8",
    });

    const labelOnly = await noProject.resolveScope({ label: "x" });
    await expect(noProject.create(labelOnly, draft())).rejects.toThrow(/needs a project/);
  });

  it("drops priority for good when the project's screens do not have it", async () => {
    const { jira: j, adapter: a } = setup({ priorityEditable: false });
    const s = await a.resolveScope({ label: "ic-master" });

    await a.create(s, draft({ priority: "high" }));
    const created = await a.create(s, draft({ priority: "low" }));
    await a.update(created, { priority: "high", title: "Renamed" });

    const sentPriority = j
      .writes()
      .filter((r) => JSON.stringify(r.body ?? {}).includes('"priority"'));
    expect(sentPriority).toHaveLength(1);
    expect(j.get(created.externalKey ?? "")?.fields.summary).toBe("Renamed");
  });
});

describe("JiraAdapter.update and close", () => {
  it("sends only the patched fields, and clears an emptied description", async () => {
    const { jira, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft({ description: "Some text" }));

    const updated = await adapter.update(created, { description: "", priority: null });

    const put = jira.writes().filter((r) => r.method === "PUT" && !r.path.includes("properties"));
    expect(put.at(-1)?.body).toEqual({ fields: { description: null } });
    expect(updated.description).toBe("");
  });

  it("walks a strict workflow hop by hop and fills a required resolution", async () => {
    const { jira, adapter } = setup({ workflow: STRICT_WORKFLOW });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft());

    const done = await adapter.update(created, { status: "done" });
    expect(done).toMatchObject({ status: "done", nativeStatus: "Done" });
    const transitions = jira.writes().filter((r) => r.path.endsWith("/transitions"));
    expect(transitions.map((r) => r.body)).toEqual([
      { transition: { id: "11" } },
      { transition: { id: "12" }, fields: { resolution: { name: "Done" } } },
    ]);
  });

  it("closes as cancelled with the Won't Do resolution when the workflow has no such status", async () => {
    const { jira, adapter } = setup({ workflow: STRICT_WORKFLOW });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft({ status: "in-progress" }));

    const closed = await adapter.close(created, "cancelled");

    // No "Won't Do" status exists, so it lands on Done; the resolution records why.
    expect(closed.nativeStatus).toBe("Done");
    expect(jira.writes().at(-1)?.body).toMatchObject({
      fields: { resolution: { name: "Won't Do" } },
    });
  });

  it("settles for the right category when the exact status does not exist", async () => {
    const { adapter } = setup({ workflow: STRICT_WORKFLOW });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft());

    const review = await adapter.update(created, { status: "review" });
    expect(review.nativeStatus).toBe("In Progress");
    const deferred = await adapter.update(review, { status: "deferred" });
    expect(deferred.nativeStatus).toBe("To Do");
  });

  it("says which issue is stuck when the workflow offers no way", async () => {
    const { adapter } = setup({
      workflow: {
        statuses: { "To Do": "new", Done: "done" },
        transitions: [{ from: ["Done"], to: "To Do" }],
      },
    });
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft());

    const error = await adapter.update(created, { status: "done" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraTransitionError);
    expect((error as Error).message).toMatch(/ICM-1 cannot move from "To Do" to done/);
  });

  it("reports a deleted issue as not found", async () => {
    const { jira, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic-master" });
    const created = await adapter.create(scope, draft());
    jira.remove(created.externalKey ?? "");

    await expect(adapter.update(created, { title: "x" })).rejects.toBeInstanceOf(
      RemoteNotFoundError,
    );
    await expect(adapter.close(created, "done")).rejects.toBeInstanceOf(RemoteNotFoundError);
  });

  it("predicts how Markdown reads back after the ADF round trip", () => {
    const { adapter } = setup();
    expect(adapter.roundTrip("description", "*soft* and\n\n* star")).toBe("_soft_ and\n\n- star");
    expect(adapter.roundTrip("title", "*kept*")).toBe("*kept*");
    expect(adapter.roundTrip("description", "")).toBe("");
  });
});

describe("registry", () => {
  it("builds the Jira adapter for jira targets, and a test override does not erase it", async () => {
    const context = {
      target: makeTarget(),
      credentials: { email: "bot@example.com", token: "t", missing: [] },
      dryRun: true,
    };
    expect(hasTrackerAdapter("jira")).toBe(true);
    expect(await createTrackerAdapter(context)).toBeInstanceOf(JiraAdapter);

    const unregister = registerTrackerAdapter("jira", () => new FakeTracker({ provider: "jira" }));
    expect(await createTrackerAdapter(context)).toBeInstanceOf(FakeTracker);
    unregister();
    expect(await createTrackerAdapter(context)).toBeInstanceOf(JiraAdapter);
  });
});

// ── through the engine ───────────────────────────────────────────────────────

const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");
const LOCAL_NEW = new Date("2026-12-09T12:00:00.000Z");

async function engineHarness(options: FakeJiraOptions = {}) {
  const { jira, adapter } = setup({ pageSize: 2, ...options });
  const dir = await mkdtemp(join(tmpdir(), "imperial-jira-push-"));
  const storePath = join(dir, "tasks.json");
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
  const tasks = () => repo().findAll({ tag: "master" });
  const task = async (id: number) => (await tasks()).find((t) => t.id === id) as Task;
  return { jira, adapter, repo, run, tasks, task, state: () => state };
}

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

describe("Jira push through the sync engine", () => {
  it("creates marked issues, then a second run reads them back and writes nothing", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1, { status: "in-progress", priority: "high" }));
    await h.repo().create(localTask(2));

    const first = await h.run();
    expect(first.errors).toBe(0);
    expect(first.plan.map((p) => p.action)).toEqual(["create", "create"]);
    const issue = h.jira.get("ICM-1");
    expect(issue?.fields).toMatchObject({
      summary: "Task 1",
      status: { name: "In Progress" },
      priority: { name: "High" },
    });
    expect(issue?.fields.labels).toContain("ic-master");
    expect(issue?.properties?.["impcom.sync"]).toEqual({
      syncId: (await h.task(1)).metadata?.syncId,
    });

    const writes = h.jira.writes().length;
    expect((await h.run()).plan).toEqual([]);
    expect(h.jira.writes()).toHaveLength(writes);
  });

  it("pushes local edits and pulls Jira edits", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();

    await h.repo(LOCAL_NEW).update(1, { title: "Renamed locally", status: "done" });
    const pushed = await h.run();
    expect(pushed.plan).toMatchObject([{ action: "push", fields: ["title", "status"] }]);
    expect(h.jira.get("ICM-1")?.fields).toMatchObject({
      summary: "Renamed locally",
      status: { name: "Done" },
    });

    h.jira.edit("ICM-1", {
      description: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "Edited in Jira" }] }],
      },
    });
    const pulled = await h.run();
    expect(pulled.plan).toMatchObject([{ action: "pull", fields: ["description"] }]);
    expect((await h.task(1)).description).toBe("Edited in Jira");
  });

  it("does not mistake the ADF round trip for a remote edit", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1, { description: "*soft* emphasis\n\n* star bullet" }));
    await h.run();

    h.jira.edit("ICM-1", { summary: "Renamed in Jira" });
    const result = await h.run();

    expect(result.plan).toMatchObject([{ action: "pull", fields: ["title"] }]);
    expect((await h.task(1)).description).toBe("*soft* emphasis\n\n* star bullet");
    expect((await h.run()).plan).toEqual([]);
  });

  it("keeps a local status that the workflow can only approximate", async () => {
    const h = await engineHarness({ workflow: STRICT_WORKFLOW });
    await h.repo().create(localTask(1, { status: "review" }));
    await h.run();
    expect(h.jira.get("ICM-1")?.fields.status?.name).toBe("In Progress");

    h.jira.edit("ICM-1", { summary: "Renamed in Jira" });
    expect((await h.run()).plan).toMatchObject([{ action: "pull", fields: ["title"] }]);
    expect((await h.task(1)).status).toBe("review");

    h.jira.edit("ICM-1", { status: { name: "Done", category: "done" } });
    expect((await h.run()).plan).toMatchObject([{ action: "pull", fields: ["status"] }]);
    expect((await h.task(1)).status).toBe("done");
  });

  it("adopts the issue instead of duplicating it when a create fails after Jira stored it", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    h.jira.failNextCreate("after");

    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(h.jira.all()).toHaveLength(1);
    expect(h.state().bindings[0]).toMatchObject({ state: "active", externalKey: "ICM-1" });
    expect((await h.run()).plan).toEqual([]);
    expect(h.jira.all()).toHaveLength(1);
  });

  it("retries a create that failed before Jira stored anything", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    h.jira.failNextCreate("before");

    const first = await h.run();
    expect(first.errors).toBe(1);
    expect(h.jira.all()).toHaveLength(0);

    await h.run();
    expect(h.jira.all()).toHaveLength(1);
  });

  it("closes the issue as cancelled when the local task is deleted", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();

    await h.repo().delete(1);
    await h.run();

    expect(h.jira.get("ICM-1")?.fields.status?.name).toBe("Won't Do");
  });
});
