import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../../src/schemas/index.js";
import { FileTaskRepository } from "../../src/storage/index.js";
import { type SyncEngineOptions, runSyncEngine } from "../../src/sync/engine.js";
import { RateLimitError } from "../../src/sync/http/scheduler.js";
import { LinearAdapter } from "../../src/sync/linear/adapter.js";
import { LinearClient, createLinearScheduler } from "../../src/sync/linear/client.js";
import { createLinearAdapter } from "../../src/sync/linear/index.js";
import {
  issueIdFor,
  markerUrl,
  priorityFromLinear,
  priorityToLinear,
  stateFor,
  statusFromLinear,
  syncIdFromUrl,
} from "../../src/sync/linear/mapping.js";
import { createTrackerAdapter } from "../../src/sync/registry.js";
import { type SyncState, emptySyncState } from "../../src/sync/state.js";
import { type TrackerTarget, parseTrackerTargets } from "../../src/sync/targets.js";
import type { RemoteIssue, ResolvedScope } from "../../src/sync/tracker.js";
import {
  DEFAULT_STATES,
  FakeLinear,
  type FakeLinearOptions,
  PERSON,
  VIEWER,
} from "../support/fake-linear.js";
import { draft, runTrackerContract } from "../support/tracker-contract.js";

const SYNC_ID = "3f2a9c1e-7b4d-4e8a-9c0f-1234567890ab";

function makeTarget(overrides: Record<string, unknown> = {}): TrackerTarget {
  const { targets, errors } = parseTrackerTargets({
    lin: {
      provider: "linear",
      team: "ENG",
      tags: { master: { label: "ic:master" } },
      ...overrides,
    },
  });
  const target = targets[0];
  if (!target) throw new Error(errors.map((e) => e.message).join("; "));
  return target;
}

/** A clock that moves forward when the scheduler sleeps, so rate windows drain. */
function testClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
    },
  };
}

function setup(options: FakeLinearOptions = {}, targetOverrides: Record<string, unknown> = {}) {
  const linear = new FakeLinear(options);
  const { clock, sleeps } = testClock();
  const client = new LinearClient({
    apiKey: "lin_api_test",
    url: linear.url,
    fetch: linear.fetch,
    scheduler: createLinearScheduler({ clock }),
  });
  const adapter = new LinearAdapter({ client, target: makeTarget(targetOverrides) });
  return { linear, adapter, client, sleeps };
}

async function collect(iterable: AsyncIterable<RemoteIssue>): Promise<RemoteIssue[]> {
  const out: RemoteIssue[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

runTrackerContract("linear (fake GraphQL API)", async () => {
  const { adapter, linear } = setup({ pageSize: 2 });
  return {
    adapter,
    selector: { label: "ic:contract" },
    invalidSelector: { epic: "X-1" },
    archive: async (ref) => linear.trash(ref.externalId),
  };
});

describe("Linear mapping", () => {
  it("reads status from the state type, review from the name, statusMap first", () => {
    expect(statusFromLinear({ name: "Triage", type: "triage" })).toBe("pending");
    expect(statusFromLinear({ name: "Icebox", type: "backlog" })).toBe("deferred");
    expect(statusFromLinear({ name: "Ready", type: "unstarted" })).toBe("pending");
    expect(statusFromLinear({ name: "Building", type: "started" })).toBe("in-progress");
    expect(statusFromLinear({ name: "In QA", type: "started" })).toBe("review");
    expect(statusFromLinear({ name: "Shipped", type: "completed" })).toBe("done");
    expect(statusFromLinear({ name: "Won't fix", type: "canceled" })).toBe("cancelled");
    expect(statusFromLinear({ name: "Duplicate", type: "duplicate" })).toBe("cancelled");
    expect(statusFromLinear({ name: "Building", type: "started" }, { review: "building" })).toBe(
      "review",
    );
  });

  it("moves to the first state of the right type, or the statusMap's state", () => {
    const states = [...DEFAULT_STATES].reverse();
    expect(stateFor("pending", states).name).toBe("Todo");
    expect(stateFor("deferred", states).name).toBe("Backlog");
    expect(stateFor("in-progress", states).name).toBe("In Progress");
    expect(stateFor("review", states).name).toBe("In Review");
    expect(stateFor("done", states).name).toBe("Done");
    expect(stateFor("cancelled", states).name).toBe("Canceled");
    expect(stateFor("pending", states, { pending: "triage" }).name).toBe("Triage");
    expect(() => stateFor("done", states, { done: "Shipped" })).toThrow(
      /no workflow state "Shipped".*States: Duplicate, Canceled/,
    );
    // A team without a review state reviews in its started state.
    const noReview = DEFAULT_STATES.filter((s) => s.name !== "In Review");
    expect(stateFor("review", noReview).name).toBe("In Progress");
  });

  it("maps priorities both ways, with names or numbers in priorityMap", () => {
    expect([0, 1, 2, 3, 4].map(priorityFromLinear)).toEqual([
      null,
      "high",
      "high",
      "medium",
      "low",
    ]);
    expect(priorityToLinear("high")).toBe(2);
    expect(priorityToLinear("high", { high: "Urgent" })).toBe(1);
    expect(priorityToLinear("low", { low: "3" })).toBe(3);
    expect(priorityToLinear("low", { low: "Someday" })).toBe(4);
  });

  it("derives a stable UUID v4 per target and sync id, and a marker URL", () => {
    const id = issueIdFor("lin", SYNC_ID);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(issueIdFor("lin", SYNC_ID)).toBe(id);
    expect(issueIdFor("other", SYNC_ID)).not.toBe(id);
    expect(syncIdFromUrl(markerUrl("a b/c"))).toBe("a b/c");
    expect(syncIdFromUrl("https://example.com/task/x")).toBeUndefined();
  });
});

describe("LinearAdapter scope", () => {
  it("resolves the target's team, a project by name, and rejects unknown teams and keys", async () => {
    const { linear, adapter } = setup();
    const projectId = linear.addProject("Checkout v2");

    const scope = await adapter.resolveScope({ project: "checkout V2" });

    expect(scope.data).toMatchObject({ teamId: linear.teamId, teamKey: "ENG", projectId });
    await expect(adapter.resolveScope({ team: "NOPE" })).rejects.toThrow(/no team with key "NOPE"/);
    await expect(adapter.resolveScope({ project: "Missing" })).rejects.toThrow(
      /team ENG has no project "Missing"/,
    );
    await expect(adapter.resolveScope({ milestone: "v1" })).rejects.toThrow(
      /team, label and project; not milestone/,
    );
  });

  it("sends a personal key as is and an OAuth token as Bearer", async () => {
    const { linear } = setup();
    for (const apiKey of ["lin_api_abc", "lin_oauth_abc"]) {
      const client = new LinearClient({ apiKey, url: linear.url, fetch: linear.fetch });
      await new LinearAdapter({ client, target: makeTarget() }).resolveScope({});
    }
    expect(linear.requests.map((r) => r.headers.get("authorization"))).toEqual([
      "lin_api_abc",
      "Bearer lin_oauth_abc",
    ]);
  });
});

describe("LinearAdapter push", () => {
  let linear: FakeLinear;
  let adapter: LinearAdapter;
  let scope: ResolvedScope;

  beforeEach(async () => {
    ({ linear, adapter } = setup());
    scope = await adapter.resolveScope({ label: "ic:master" });
  });

  it("creates the issue under ImpCom's id, in the right state, with label and marker", async () => {
    const created = await adapter.create(
      scope,
      draft({ syncId: SYNC_ID, title: "Ship it", status: "review", priority: "high" }),
    );

    const stored = linear.get(issueIdFor("lin", SYNC_ID));
    expect(stored).toMatchObject({ title: "Ship it", stateId: "st-review", priority: 2 });
    expect(linear.labels.find((l) => l.id === stored?.labelIds[0])?.name).toBe("ic:master");
    expect(linear.attachmentsOf(stored?.id as string)).toEqual([markerUrl(SYNC_ID)]);
    expect(created).toMatchObject({
      externalKey: "ENG-1",
      status: "review",
      nativeStatus: "In Review",
      priority: "high",
      syncId: SYNC_ID,
    });
  });

  it("reuses an existing label, team or workspace, and creates it only once", async () => {
    const workspace = linear.addLabel("ic:shared", false);
    const shared = await adapter.resolveScope({ label: "IC:Shared" });
    await adapter.create(shared, draft());
    await adapter.create(scope, draft());
    await adapter.create(scope, draft());

    expect(linear.all()[0]?.labelIds).toEqual([workspace]);
    expect(linear.count("CreateLabel")).toBe(1);
  });

  it("does not make a second issue when the create reply is lost", async () => {
    linear.failNextCreate("lost");
    const created = await adapter.create(scope, draft({ syncId: SYNC_ID }));

    expect(linear.all()).toHaveLength(1);
    expect(created.syncId).toBe(SYNC_ID);
    expect(linear.attachmentsOf(created.externalId)).toEqual([markerUrl(SYNC_ID)]);

    // A retry, e.g. by a run that crashed before saving the binding, finds the same issue.
    const again = await adapter.create(scope, draft({ syncId: SYNC_ID }));
    expect(again.externalId).toBe(created.externalId);
    expect(linear.all()).toHaveLength(1);
    expect(linear.count("CreateIssue")).toBe(1);
  });

  it("reports a refused create as RemoteRejectedError", async () => {
    linear.failNextCreate("reject");
    await expect(adapter.create(scope, draft())).rejects.toMatchObject({
      name: "RemoteRejectedError",
      message: expect.stringMatching(/shorter than 256/),
    });
    expect(linear.all()).toHaveLength(0);
  });

  it("still creates when the marker attachment is refused, and finds the issue by id", async () => {
    linear.rejectAttachments();
    const created = await adapter.create(scope, draft({ syncId: SYNC_ID }));

    expect(created.syncId).toBe(SYNC_ID);
    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalId).toBe(created.externalId);
  });

  it("starts over under a new id when the old issue was deleted", async () => {
    const first = await adapter.create(scope, draft({ syncId: SYNC_ID }));
    linear.trash(first.externalId);

    expect(await adapter.findByMarker(scope, SYNC_ID)).toBeUndefined();
    const second = await adapter.create(scope, draft({ syncId: SYNC_ID }));

    expect(second.externalId).not.toBe(first.externalId);
    expect((await adapter.findByMarker(scope, SYNC_ID))?.externalId).toBe(second.externalId);
  });

  it("changes only what differs, and keeps a state that already means the status", async () => {
    const created = await adapter.create(scope, draft({ status: "in-progress" }));
    linear.states.push({ id: "st-qa", name: "In QA", type: "started", position: 3.5 });
    linear.edit(created.externalId, { stateId: "st-qa" });
    const before = linear.count("UpdateIssue");

    const same = await adapter.update(created, {
      status: "review",
      title: created.title,
      priority: "medium",
    });

    expect(linear.count("UpdateIssue")).toBe(before);
    expect(same.nativeStatus).toBe("In QA");

    const moved = await adapter.update(created, { status: "done", priority: null });
    expect(moved).toMatchObject({ status: "done", nativeStatus: "Done", priority: null });
    expect(linear.get(created.externalId)?.priority).toBe(0);
  });

  it("reports a deleted issue as not found", async () => {
    const created = await adapter.create(scope, draft());
    linear.trash(created.externalId);

    await expect(adapter.update(created, { title: "x" })).rejects.toMatchObject({
      name: "RemoteNotFoundError",
    });
  });
});

describe("LinearAdapter pull", () => {
  it("lists the tag's issues, archived ones included, and filters by project and time", async () => {
    const { linear, adapter } = setup({ pageSize: 2 });
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const mine = await adapter.create(scope, draft({ title: "Mine" }));
    const theirs = linear.seed({ title: "Theirs", labels: ["ic:master"], priority: 1 });
    linear.seed({ title: "Untagged" });
    const gone = await adapter.create(scope, draft({ title: "Gone" }));
    linear.archive(gone.externalId);

    const all = await collect(adapter.listChanged(scope, {}));

    expect(all.map((i) => i.title).sort()).toEqual(["Gone", "Mine", "Theirs"]);
    expect(all.find((i) => i.title === "Theirs")).toMatchObject({
      externalId: theirs,
      priority: "high",
      status: "pending",
    });
    expect(all.find((i) => i.title === "Gone")?.archived).toBe(true);
    expect(linear.requests.find((r) => r.operation === "Issues")?.variables.filter).toMatchObject({
      team: { id: { eq: linear.teamId } },
      labels: { some: { name: { eqIgnoreCase: "ic:master" } } },
    });

    linear.edit(mine.externalId, { title: "Mine, edited" });
    const latest = linear.get(mine.externalId)?.updated as number;
    const since = await collect(
      adapter.listChanged(scope, { since: new Date(latest).toISOString() }),
    );
    expect(since.map((i) => i.title)).toEqual(["Mine, edited"]);
  });

  it("does not report a closed issue Linear auto-archived as deleted", async () => {
    const { linear, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const done = await adapter.create(scope, draft({ status: "done" }));
    linear.archive(done.externalId);

    const [listed] = await collect(adapter.listChanged(scope, {}));

    expect(listed).toMatchObject({ status: "done", archived: false });
  });

  it("finds an adopted issue by its attachment URL", async () => {
    const { linear, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const id = linear.seed({ title: "Adopted" });
    const client = new LinearClient({ apiKey: "k", url: linear.url, fetch: linear.fetch });
    await client.request(
      "mutation AttachMarker($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }",
      { input: { issueId: id, url: markerUrl(SYNC_ID), title: "ImpCom task" } },
    );

    expect((await adapter.findByMarker(scope, SYNC_ID))?.title).toBe("Adopted");
    expect(await adapter.findByMarker(scope, "unknown")).toBeUndefined();
  });
});

describe("Linear relations", () => {
  it("stores blocked-by as 'blocks' relations and keeps ones to issues ImpCom does not sync", async () => {
    const { linear, adapter } = setup();
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const blocker = await adapter.create(scope, draft({ title: "Blocker" }));
    const blocked = await adapter.create(scope, draft({ title: "Blocked" }));
    const outsider = linear.seed({ title: "Outside ImpCom" });
    linear.block(outsider, blocked.externalId);
    const isManaged = (ref: { externalId: string }) => ref.externalId !== outsider;

    await adapter.setRelations(blocked, { blockedBy: [blocker], isManaged });
    expect(linear.blockersOf(blocked.externalId).sort()).toEqual(
      [outsider, blocker.externalId].sort(),
    );

    await adapter.setRelations(blocked, { blockedBy: [], isManaged });
    expect(linear.blockersOf(blocked.externalId)).toEqual([outsider]);
    const reread = await adapter.findByMarker(scope, blocked.syncId as string);
    expect(reread?.blockedByExternalIds).toEqual([outsider]);
  });

  it("pushes local dependencies through the engine", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.repo().create({ ...localTask(2), dependencies: [1] });
    await h.run();

    const blocker = h.linear.all().find((i) => i.title === "Task 1");
    const blocked = h.linear.all().find((i) => i.title === "Task 2");
    expect(h.linear.blockersOf(blocked?.id as string)).toEqual([blocker?.id]);
    expect((await h.run()).errors).toBe(0);
  });
});

describe("Linear through the engine", () => {
  it("pulls a state change made in Linear", async () => {
    const h = await engineHarness();
    await h.repo().create(localTask(1));
    await h.run();
    const issue = h.linear.all()[0];
    h.linear.edit(issue?.id as string, { stateId: "st-review", title: "Renamed in Linear" });

    const result = await h.run();

    expect(result.errors).toBe(0);
    expect(await h.task(1)).toMatchObject({ status: "review", title: "Renamed in Linear" });
  });

  it("stops at the hourly limit and resumes on the next run without duplicates", async () => {
    const h = await engineHarness();
    for (let id = 1; id <= 4; id++) await h.repo().create(localTask(id));
    // Scope, two creates (lookup, label, create, attach…), then the limit.
    h.linear.rateLimitAfter(9);

    const first = await h.run();

    expect(first.errors).toBe(1);
    expect(first.plan.at(-1)?.detail).toMatch(/rate limit.*next sync resumes/i);
    expect(h.sleeps.filter((ms) => ms >= 60_000)).toEqual([]);
    const made = h.linear.all().length;
    expect(made).toBeGreaterThan(0);
    expect(made).toBeLessThan(4);

    h.linear.rateLimitAfter(Number.POSITIVE_INFINITY);
    const second = await h.run();

    expect(second.errors).toBe(0);
    expect(
      h.linear
        .all()
        .map((i) => i.title)
        .sort(),
    ).toEqual(["Task 1", "Task 2", "Task 3", "Task 4"]);
  });

  it("turns a RATELIMITED reply into RateLimitError when the reset is far off", async () => {
    const { linear, adapter } = setup();
    linear.rateLimitAfter(0, 30 * 60_000);
    await expect(adapter.resolveScope({})).rejects.toBeInstanceOf(RateLimitError);
  });

  it("waits out a short limit and carries on", async () => {
    const linear = new FakeLinear();
    const { clock, sleeps } = testClock();
    let limited = 1;
    const client = new LinearClient({
      apiKey: "k",
      url: linear.url,
      fetch: async (input, init) => {
        if (limited-- > 0) {
          const body = JSON.stringify({ errors: [{ extensions: { code: "RATELIMITED" } }] });
          return new Response(body, { status: 429, headers: { "retry-after": "5" } });
        }
        return linear.fetch(input, init);
      },
      scheduler: createLinearScheduler({ clock }),
    });
    const scope = await new LinearAdapter({ client, target: makeTarget() }).resolveScope({});

    expect(scope.data).toMatchObject({ teamKey: "ENG" });
    expect(sleeps).toContain(5000);
  });
});

describe("LinearAdapter.discover", () => {
  it("reports states with what they map to, open projects as deliverables, and activity", async () => {
    const { linear, adapter } = setup();
    linear.addProject("Checkout v2");
    linear.addProject("Old launch", true);
    linear.addLabel("bug");
    const scope = await adapter.resolveScope({ label: "ic:master" });
    const created = await adapter.create(scope, draft({ title: "Mine" }));
    await adapter.update(created, { title: "Mine, renamed", status: "in-progress" });
    const theirs = linear.seed({ title: "Theirs" });
    linear.edit(theirs, { description: "Context", priority: 1 }, PERSON);

    const snap = await adapter.discover();

    expect(snap).toMatchObject({
      provider: "linear",
      account: { id: VIEWER },
      project: "ENG",
      projects: [{ key: "ENG", name: "Engineering" }],
      priorities: ["Urgent", "High", "Medium", "Low"],
      containers: [{ kind: "project", key: "Checkout v2", name: "Checkout v2", deliverable: true }],
    });
    expect(snap.statuses).toContainEqual({
      name: "In Review",
      category: "indeterminate",
      maps: "review",
    });
    expect(snap.statuses).toContainEqual({ name: "Backlog", category: "new", maps: "deferred" });
    expect(snap.labels).toEqual(expect.arrayContaining(["bug", "ic:master"]));
    expect(snap.activity.edits).toMatchObject({
      title: { people: 0, impcom: 1 },
      status: { people: 0, impcom: 1 },
      description: { people: 1, impcom: 0 },
      priority: { people: 1, impcom: 0 },
    });
  });
});

describe("Linear adapter factory", () => {
  const context = (overrides: Record<string, unknown> = {}, token?: string) => ({
    target: makeTarget(overrides),
    credentials: { token, missing: token ? [] : ["LINEAR_API_KEY"] },
    dryRun: true,
  });

  it("is built in", async () => {
    expect(await createTrackerAdapter(context({}, "lin_api_x"))).toBeInstanceOf(LinearAdapter);
  });

  it("names the env var when there is no key", () => {
    expect(() => createLinearAdapter(context({ auth: { tokenEnv: "MY_LINEAR" } }))).toThrow(
      /set MY_LINEAR/,
    );
  });
});

// ── engine harness ───────────────────────────────────────────────────────────

const LOCAL_OLD = new Date("2026-12-09T08:00:00.000Z");

async function engineHarness(options: FakeLinearOptions = {}) {
  const { linear, adapter, sleeps } = setup({ pageSize: 2, ...options });
  const storePath = join(await mkdtemp(join(tmpdir(), "imperial-linear-")), "tasks.json");
  const repo = (now = LOCAL_OLD) => new FileTaskRepository({ storePath, now });
  let state: SyncState = emptySyncState();
  const run = async (overrides: Partial<SyncEngineOptions> = {}) => {
    const result = await runSyncEngine({
      target: "lin",
      tag: "master",
      selector: { label: "ic:master" },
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
  return { linear, adapter, sleeps, repo, run, task, state: () => state };
}

function localTask(id: number): Task {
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
  };
}
